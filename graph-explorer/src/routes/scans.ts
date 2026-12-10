// Raw files for the page. 3D scans, per scan: <scan>.ply (the scanner's file, on the scanned object), and <scan>.view and
// <scan>.png on each plant (or on the scanned object); the page makes the copies. Photos came with an import. Both are stored
// through raw-files.ts.
import { createHash } from "node:crypto";
import { authedBytes, authedDelete, authedGet, authedGetOne, authedPostText, compactUri, respondOpenSilexErrors, OpenSilexError } from "../opensilex.ts";
import type { RouteHandler } from "../http.ts";
import { instrumentPlugins } from "../import/plugins.ts";
import { dataFiles, rawFiles, rawProvenance, storeRawFile, type DataFile } from "../raw-files.ts";
import { csvRows } from "./graph.ts";

const enc = encodeURIComponent;
const MAX_FILE = 104857600; // PHIS refuses a data file this big or bigger
const KINDS: Record<string, string> = { original: "ply", view: "view", top: "png" };
const IMAGE_TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png" };

// The experiment's objects with the object each is part of there.
async function targets(experiment: string) {
  const objects = (await authedGet(`/core/scientific_objects?experiment=${enc(experiment)}&page_size=5000`)).result;
  if (!objects.length) return [];
  const rows = csvRows(await authedPostText("/core/scientific_objects/export", { experiment, uris: objects.map((o) => o.uri) }));
  const col = rows[0]?.indexOf("vocabulary:isPartOf") ?? -1;
  const parent = new Map<string, string>();
  for (const r of rows.slice(2)) if (col >= 0 && r[col]) parent.set(await compactUri(r[0]), await compactUri(r[col].split(",")[0].trim()));
  return Promise.all(objects.map(async (o) => ({ id: String(o.uri), name: String(o.name), parent: parent.get(await compactUri(String(o.uri))) ?? null })));
}

// The scans an object shows in one experiment: its own files, plus the original from the object that was scanned.
async function scansOf(object: string, experiment: string) {
  const scanFiles = (target: string) => rawFiles(`targets=${enc(target)}&experiments=${enc(experiment)}`);
  const mine = await scanFiles(object);
  const self = await compactUri(object);
  const elsewhere = new Set<string>();
  for (const f of mine) if (f.metadata?.scanned && (await compactUri(f.metadata.scanned)) !== self) elsewhere.add(f.metadata.scanned);
  const originals: DataFile[] = [];
  for (const o of elsewhere) originals.push(...(await scanFiles(o)).filter((f) => f.metadata?.kind === "original"));
  const scans = new Map<string, { scan: string; date: string; experiment: string; scanned: string; view?: string; top?: string; original?: string }>();
  for (const f of [...mine, ...originals]) {
    const { kind, scan, scanned } = f.metadata ?? {};
    const experiment = f.provenance.experiments?.[0] ?? "";
    if (!kind || !scan || !KINDS[kind]) continue;
    const key = `${experiment} ${scan}`;
    // an original of a scan this object has no part in is not its scan
    if (!scans.has(key) && originals.includes(f)) continue;
    const row = scans.get(key) ?? scans.set(key, { scan, date: f.date, experiment, scanned: scanned ?? object }).get(key)!;
    row[kind as "view" | "top" | "original"] = f.uri;
    if (f.metadata?.original && !row.original) row.original = f.metadata.original; // made from a file uploaded in PHIS itself
  }
  return [...scans.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// Every scan of an experiment, one row per scan: how many plants have a view of it, and one plant to open it on.
async function scansIn(experiment: string) {
  const scans = new Map<string, { scan: string; scanned: string; date: string; plants: Set<string>; object: string }>();
  for (const f of await rawFiles(`experiments=${enc(experiment)}`)) {
    const { kind, scan, scanned } = f.metadata ?? {};
    if (!kind || !scan || !scanned || !KINDS[kind]) continue;
    const row = scans.get(`${scan} ${scanned}`) ?? scans.set(`${scan} ${scanned}`, { scan, scanned, date: f.date, plants: new Set(), object: scanned }).get(`${scan} ${scanned}`)!;
    if (f.date < row.date) row.date = f.date;
    if (kind === "view") { row.plants.add(f.target); if (row.plants.size === 1) row.object = f.target; }
  }
  return [...scans.values()].map(({ plants, ...r }) => ({ ...r, plants: plants.size })).sort((a, b) => a.date.localeCompare(b.date));
}

// Every scan of an experiment for the page's grid of pictures: the scanned object's name and each plant's top-down picture.
async function scanGrid(experiment: string) {
  const objects = (await authedGet(`/core/scientific_objects?experiment=${enc(experiment)}&page_size=100000`)).result;
  const names = new Map(await Promise.all(objects.map(async (o) => [await compactUri(String(o.uri)), String(o.name ?? o.uri)] as const)));
  const name = async (uri: string) => names.get(await compactUri(uri)) ?? uri;
  const scans = new Map<string, { scan: string; scanned: string; name: string; date: string; tops: { plant: string; name: string; id: string }[] }>();
  for (const f of await rawFiles(`experiments=${enc(experiment)}`)) {
    const { kind, scan, scanned } = f.metadata ?? {};
    if (!kind || !scan || !scanned || !KINDS[kind]) continue;
    const key = `${scan} ${scanned}`;
    const row = scans.get(key) ?? scans.set(key, { scan, scanned, name: await name(scanned), date: f.date, tops: [] }).get(key)!;
    if (f.date < row.date) row.date = f.date;
    if (kind === "top") row.tops.push({ plant: f.target, name: await name(f.target), id: f.uri });
  }
  for (const s of scans.values()) s.tops.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  return [...scans.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export const handleScans: RouteHandler = async (req, res, { pathname, searchParams }) => {
  if (pathname !== "/api/scans" && !pathname.startsWith("/api/scans/") && pathname !== "/api/photos") return false;
  const q = (k: string) => searchParams.get(k) ?? "";
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const need = (...keys: string[]) => {
    const missing = keys.filter((k) => !q(k));
    if (missing.length) throw new OpenSilexError(400, `${missing.join(", ")} required`);
  };

  await respondOpenSilexErrors(res, async () => {
    if (pathname === "/api/scans/targets" && req.method === "GET") {
      need("experiment");
      return reply(200, await targets(q("experiment")));
    }
    if (pathname === "/api/scans/summary" && req.method === "GET") {
      need("experiment");
      return reply(200, { scans: await scansIn(q("experiment")) });
    }
    if (pathname === "/api/scans/grid" && req.method === "GET") {
      need("experiment");
      return reply(200, { scans: await scanGrid(q("experiment")) });
    }
    if (pathname === "/api/scans" && req.method === "GET") {
      need("object", "experiment");
      return reply(200, { scans: await scansOf(q("object"), q("experiment")) });
    }
    if (pathname === "/api/photos" && req.method === "GET") {
      need("object", "experiment");
      const photos = (await rawFiles(`targets=${enc(q("object"))}&experiments=${enc(q("experiment"))}`)).filter((f) => f.metadata?.kind === "photo")
        .map((f) => ({ id: f.uri, name: f.filename, date: f.date, view: f.metadata?.view }))
        .sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name, "en", { numeric: true }));
      return reply(200, { photos });
    }
    if (pathname === "/api/scans/content" && req.method === "GET") {
      need("id");
      // The description first: it gives the file's name, and a file this account may not see ends here.
      const d = (await authedGetOne(`/core/datafiles/${enc(q("id"))}/description`)).result;
      const bytes = await authedBytes(`/core/datafiles/${enc(q("id"))}`);
      const name = String(d.filename ?? "file").replace(/[^\w.-]/g, "_");
      const image = IMAGE_TYPES[name.split(".").pop()!.toLowerCase()]; // shown in the page; everything else is saved
      res.writeHead(200, {
        "Content-Type": image ?? "application/octet-stream",
        "Content-Length": bytes.length,
        "Content-Disposition": `${image ? "inline" : "attachment"}; filename="${name}"`,
        "X-Content-Type-Options": "nosniff",
      });
      return void res.end(bytes);
    }
    if (pathname === "/api/scans/prepared" && req.method === "GET") {
      // Whether a file uploaded in PHIS itself has been made into a scan here: its copies name it as their original.
      need("file");
      const d = (await authedGetOne(`/core/datafiles/${enc(q("file"))}/description`)).result;
      const experiment = String((d.provenance as { experiments?: string[] } | null)?.experiments?.[0] ?? "");
      const me = await compactUri(q("file"));
      const copies = [];
      if (experiment) for (const f of await rawFiles(`experiments=${enc(experiment)}`)) if (f.metadata?.original && (await compactUri(f.metadata.original)) === me) copies.push(f);
      const view = copies.find((f) => f.metadata?.kind === "view") ?? copies[0];
      return reply(200, view ? { prepared: true, experiment, scanned: view.metadata!.scanned, scan: view.metadata!.scan, object: view.target } : { prepared: false });
    }
    if (pathname === "/api/scans/file" && req.method === "POST") {
      need("instrument", "experiment", "target", "scanned", "date", "scan", "kind");
      const plugin = (await instrumentPlugins()).find((p) => p.key === q("instrument") && p.rawProvenance);
      if (!plugin) throw new OpenSilexError(400, "That instrument has no raw files.");
      const ext = KINDS[q("kind")];
      if (!ext || !/^[\w-]+$/.test(q("scan"))) throw new OpenSilexError(400, "Unknown kind or scan name.");
      // ponytail: one file is held in memory (< 100 MB, the page sends one at a time); stream it if uploads ever run side by side.
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size >= MAX_FILE) return reply(413, { error: "PHIS takes files under 100 MB." });
        chunks.push(chunk as Buffer);
      }
      const body = Buffer.concat(chunks);
      const sha256 = createHash("sha256").update(body).digest("hex");
      if (q("kind") === "original" && q("sha256") !== sha256) return reply(400, { error: "The file arrived changed (checksum mismatch). Nothing was stored." });
      const prov = (await rawProvenance(plugin, true))!;
      const filename = `${q("scan")}.${ext}`;
      const there = (await dataFiles(`targets=${enc(q("target"))}&experiments=${enc(q("experiment"))}&provenances=${enc(prov)}`)).some((f) => f.filename === filename);
      if (there) return reply(200, { skipped: true });
      return reply(201, { id: await storeRawFile({
        provenance: prov, experiment: q("experiment"), target: q("target"), date: q("date"), filename, bytes: body,
        metadata: { kind: q("kind"), scan: q("scan"), scanned: q("scanned"), ...(q("kind") === "original" ? { sha256 } : q("original") ? { original: q("original") } : {}) },
      }) });
    }
    if (pathname === "/api/scans" && req.method === "DELETE") {
      need("experiment", "scanned", "scan");
      const names = new Set(Object.values(KINDS).map((ext) => `${q("scan")}.${ext}`));
      const scanned = await compactUri(q("scanned"));
      let deleted = 0;
      for (const f of await rawFiles(`experiments=${enc(q("experiment"))}`)) {
        if (!names.has(f.filename) || (await compactUri(f.metadata?.scanned ?? "")) !== scanned) continue;
        await authedDelete(`/core/datafiles/${enc(f.uri)}`);
        deleted++;
      }
      return reply(200, { deleted });
    }
    reply(404, { error: "Not found" });
  });
  return true;
};
