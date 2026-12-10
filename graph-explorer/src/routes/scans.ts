// Raw files for the page. 3D scans, per scan: <scan>.ply (the scanner's file, on the scanned object), and <scan>.view and
// <scan>.png on each plant (or on the scanned object); the page makes the copies. Photos came with an import. Both are stored
// through raw-files.ts.
import { createHash } from "node:crypto";
import { authedBytes, authedDelete, authedGet, authedGetOne, authedPostText, compactUri, respondOpenSilexErrors, OpenSilexError } from "../opensilex.ts";
import type { RouteHandler } from "../http.ts";
import { instrumentPlugins } from "../import/plugins.ts";
import { dataFiles, rawFiles, rawProvenance, storeRawFile, type DataFile } from "../raw-files.ts";
import { csvRows } from "./graph.ts";
import { factorsOf } from "../experiment-factors.ts";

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

// Every scan of an experiment for the page's grid of pictures: the scanned object's name and each plant's top-down picture.
async function scanGrid(experiment: string) {
  const files = (await rawFiles(`experiments=${enc(experiment)}`)).filter((f) => f.metadata?.scan && f.metadata.scanned && KINDS[f.metadata.kind ?? ""]);
  if (!files.length) return []; // the objects are read only when there is something to name
  const objects = (await authedGet(`/core/scientific_objects?experiment=${enc(experiment)}&page_size=100000`)).result;
  const names = new Map(await Promise.all(objects.map(async (o) => [await compactUri(String(o.uri)), String(o.name ?? o.uri)] as const)));
  const name = async (uri: string) => names.get(await compactUri(uri)) ?? uri;
  const scans = new Map<string, { scan: string; scanned: string; name: string; date: string; levels?: Record<string, string>; tops: { plant: string; name: string; id?: string; view?: string }[] }>();
  for (const f of files) {
    const { kind, scan, scanned } = f.metadata as { kind: string; scan: string; scanned: string };
    const key = `${scan} ${scanned}`;
    const row = scans.get(key) ?? scans.set(key, { scan, scanned, name: await name(scanned), date: f.date, tops: [] }).get(key)!;
    if (f.date < row.date) row.date = f.date;
    if (kind !== "top" && kind !== "view") continue;
    const plant = await compactUri(f.target);
    let p = row.tops.find((t) => t.plant === plant);
    if (!p) row.tops.push(p = { plant, name: await name(f.target) });
    p[kind === "top" ? "id" : "view"] = f.uri;
  }
  for (const s of scans.values()) s.tops = s.tops.filter((t) => t.id); // a plant is shown by its picture
  for (const s of scans.values()) s.tops.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  // Each factor's level of the scanned object, for sorting the grid: its own, else its plants' when they all share one ("mixed" when not).
  for (const f of await factorsOf(experiment)) {
    const levelOf = new Map<string, string>();
    for (const l of f.levels ?? []) {
      const objects = (await authedGet(`/core/scientific_objects?experiment=${enc(experiment)}&factor_levels=${enc(l.uri)}&page_size=100000`)).result;
      for (const o of objects) levelOf.set(await compactUri(String(o.uri)), String(l.name));
    }
    for (const s of scans.values()) {
      const plants = new Set(s.tops.map((t) => levelOf.get(t.plant)).filter(Boolean));
      const level = levelOf.get(await compactUri(s.scanned)) ?? (plants.size === 1 ? [...plants][0] : plants.size ? "mixed" : "");
      if (level) (s.levels ??= {})[f.name] = level;
    }
  }
  return [...scans.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// A scan's extent seen from above: its 3D copy's larger side across (x or y, in its own units), which is what the top
// picture's longer side spans. The growth strip sizes the pictures by it, so all are on one scale. Files never change, so
// each is read once; the description is still asked every time, so an account that can't see the file gets nothing.
const extents = new Map<string, number>(); // ponytail: unbounded, a number per scan copy; an LRU if it ever matters
async function extentOf(id: string): Promise<number> {
  await authedGetOne(`/core/datafiles/${enc(id)}/description`);
  const known = extents.get(id);
  if (known !== undefined) return known;
  const b = await authedBytes(`/core/datafiles/${enc(id)}`), v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i + 16 <= b.length; i += 16) {
    const x = v.getFloat32(i, true), y = v.getFloat32(i + 4, true);
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  const extent = b.length >= 16 ? Math.max(x1 - x0, y1 - y0) : 0;
  extents.set(id, extent);
  return extent;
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
    if (pathname === "/api/scans/extent" && req.method === "GET") {
      need("id");
      return reply(200, { extent: await extentOf(q("id")) });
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
