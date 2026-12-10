// Every data file PHIS holds, for Browse: one row per experiment that has files (and one for files in none), and an
// experiment's files when it is opened, so the page start stays light however many files there are.
import { authedGet, compactUri, respondOpenSilexErrors, type RawItem } from "../opensilex.ts";
import type { RouteHandler } from "../http.ts";
import { dataFiles, rawProvenance, type DataFile } from "../raw-files.ts";
import { instrumentPlugins } from "../import/plugins.ts";

const enc = encodeURIComponent;
const NONE = "none";

async function experimentGroups() {
  const experiments = (await authedGet("/core/experiments?page_size=500")).result as RawItem[];
  const counted = await Promise.all(experiments.map(async (e) => ({ e, n: Number((await authedGet(`/core/datafiles/count?experiments=${enc(String(e.uri))}`)).result) || 0 })));
  return [
    ...counted.filter((c) => c.n > 0).map(({ e, n }) => ({ id: `cat-datafiles/${e.uri}`, type: "category", label: String(e.name ?? e.uri), hint: `${n} ${n === 1 ? "file" : "files"}` }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    { id: `cat-datafiles/${NONE}`, type: "category", label: "Not in an experiment", hint: "files with no experiment" },
  ];
}

// An experiment's files, each named with the object it is on (none when it is on the experiment itself). Its 3D scans are not
// rows: the page shows them as a grid of pictures (/api/scans/grid), so here are only its other files and photos.
async function filesIn(experiment: string) {
  // ponytail: PHIS has no "no experiment" filter on /core/datafiles, so Not in an experiment reads every file (only when that row
  // is opened). Past tens of thousands of files, cache it per account (accountKey) for a few minutes.
  const rows = experiment === NONE
    ? (await dataFiles("")).filter((f) => !f.provenance?.experiments?.length).map((f) => ({ id: f.uri, type: "data_file", label: f.filename }))
    : (await otherFiles(experiment, null, true)).map((f) => ({ id: f.id, type: "data_file", label: f.targetName ? `${f.name} · ${f.targetName}` : f.name }));
  return rows.sort((a, b) => a.label.localeCompare(b.label, "en", { numeric: true }));
}

const PORTAL_KINDS = new Set(["original", "view", "top", "photo"]);
const IMAGE = /\.(jpe?g|png)$/i;

// The files PHIS holds in an experiment (or on one object there) that the page's 3D scans and photos do not show already:
// not the portal's own files, and not a native original the portal has made a scan of (its copies name it as their original).
// The whole experiment is read even for one object: a block's prepared .ply is marked by copies that sit on its plants.
async function otherFiles(experiment: string, target: string | null, keepPhotos = false) {
  const raw = new Set<string>();
  for (const plugin of await instrumentPlugins()) {
    const uri = plugin.rawProvenance && (await rawProvenance(plugin, false));
    if (uri) raw.add(await compactUri(uri));
  }
  const files = await dataFiles(`experiments=${enc(experiment)}`);
  const portal = new Set<string>(), prepared = new Set<string>();
  for (const f of files) {
    if (!raw.has(await compactUri(f.provenance?.uri ?? "")) || !PORTAL_KINDS.has(f.metadata?.kind ?? "") || (keepPhotos && f.metadata?.kind === "photo")) continue;
    portal.add(f.uri);
    if (f.metadata?.original) prepared.add(await compactUri(f.metadata.original));
  }
  const only = target ? await compactUri(target) : null;
  const shown: { f: DataFile; at: string }[] = [];
  for (const f of files) {
    const at = await compactUri(f.target ?? "");
    if (!portal.has(f.uri) && !prepared.has(await compactUri(f.uri)) && (!only || at === only)) shown.push({ f, at });
  }
  if (!shown.length) return []; // the objects are read only when there is something to name
  const objects = (await authedGet(`/core/scientific_objects?experiment=${enc(experiment)}&page_size=100000`)).result as RawItem[];
  const names = new Map(await Promise.all(objects.map(async (o) => [await compactUri(String(o.uri)), String(o.name ?? o.uri)] as const)));
  return shown.map(({ f, at }) => ({ id: f.uri, name: f.filename, date: f.date, target: f.target, targetName: names.get(at) ?? "", image: IMAGE.test(f.filename) }))
    .sort((a, b) => b.date.localeCompare(a.date));
}

export const handleFiles: RouteHandler = async (req, res, { pathname, searchParams }) => {
  if (pathname === "/api/files" && req.method === "GET") {
    const experiment = searchParams.get("experiment");
    if (!experiment) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "experiment required" }));
      return true;
    }
    await respondOpenSilexErrors(res, async () => {
      const body = JSON.stringify({ files: await otherFiles(experiment, searchParams.get("target")) });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(body);
    });
    return true;
  }
  if (pathname !== "/api/datafiles" || req.method !== "GET") return false;
  await respondOpenSilexErrors(res, async () => {
    const experiment = searchParams.get("experiment");
    const body = JSON.stringify(experiment ? await filesIn(experiment) : await experimentGroups());
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(body);
  });
  return true;
};
