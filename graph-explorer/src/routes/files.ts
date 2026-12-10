// Every data file PHIS holds, for Browse: one row per experiment that has files (and one for files in none), and an
// experiment's files when it is opened, so the page start stays light however many files there are.
import { authedGet, compactUri, respondOpenSilexErrors, type RawItem } from "../opensilex.ts";
import type { RouteHandler } from "../http.ts";
import { dataFiles, type DataFile } from "../raw-files.ts";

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

// An experiment's files, each named with the object it is on (none when it is on the experiment itself).
async function filesIn(experiment: string) {
  let files: DataFile[], names = new Map<string, string>();
  if (experiment === NONE) {
    files = (await dataFiles("")).filter((f) => !f.provenance?.experiments?.length);
  } else {
    const objects = (await authedGet(`/core/scientific_objects?experiment=${enc(experiment)}&page_size=100000`)).result as RawItem[];
    names = new Map(await Promise.all(objects.map(async (o) => [await compactUri(String(o.uri)), String(o.name ?? o.uri)] as const)));
    files = await dataFiles(`experiments=${enc(experiment)}`);
  }
  const rows = await Promise.all(files.map(async (f) => {
    const on = names.get(await compactUri(f.target ?? ""));
    return { id: f.uri, type: "data_file", label: on ? `${f.filename} · ${on}` : f.filename };
  }));
  return rows.sort((a, b) => a.label.localeCompare(b.label, "en", { numeric: true }));
}

export const handleFiles: RouteHandler = async (req, res, { pathname, searchParams }) => {
  if (pathname !== "/api/datafiles" || req.method !== "GET") return false;
  await respondOpenSilexErrors(res, async () => {
    const experiment = searchParams.get("experiment");
    const body = JSON.stringify(experiment ? await filesIn(experiment) : await experimentGroups());
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(body);
  });
  return true;
};
