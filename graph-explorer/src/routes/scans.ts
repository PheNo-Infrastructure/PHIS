// Raw 3D scans as PHIS data files. Per scan: <scan>.ply (the scanner's file, on the scanned object), and <scan>.view and
// <scan>.png on each plant (or on the scanned object). All under one general provenance. The page makes the copies.
import { createHash } from "node:crypto";
import { authedBytes, authedDelete, authedGet, authedGetOne, authedPostForm, authedPostText, compactUri, escapeRegex, respondOpenSilexErrors, OpenSilexError } from "../opensilex.ts";
import type { RouteHandler } from "../http.ts";
import { createGeneralProvenance } from "../import/measurements.ts";
import { csvRows } from "./graph.ts";

const enc = encodeURIComponent;
export const PROVENANCE = "PlantEye_RawScans";
const MAX_FILE = 104857600; // PHIS refuses a data file this big or bigger
const KINDS: Record<string, { ext: string; type: string }> = {
  original: { ext: "ply", type: "vocabulary:Datafile" },
  view: { ext: "view", type: "vocabulary:Datafile" },
  top: { ext: "png", type: "vocabulary:Image" },
};
export type DataFile = { uri: string; filename: string; date: string; target: string; provenance: { uri: string; experiments?: string[] }; metadata?: Record<string, string> };

export async function dataFiles(query: string): Promise<DataFile[]> {
  const out: DataFile[] = [];
  for (let page = 0; ; page++) {
    const rows = (await authedGet(`/core/datafiles?${query}&page=${page}&page_size=500`)).result as unknown as DataFile[];
    out.push(...rows);
    if (rows.length < 500) return out;
  }
}

async function provenanceUri(create: boolean): Promise<string | null> {
  const hit = (await authedGet(`/core/provenances?name=${enc(`^${escapeRegex(PROVENANCE)}$`)}&page_size=5`)).result.find((p) => p.name === PROVENANCE);
  if (hit) return String(hit.uri);
  return create ? createGeneralProvenance(PROVENANCE, "PlantEye 3D scan") : null;
}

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

// Our files on one object: only those under the scan provenance.
async function scanFiles(object: string, prov: string, experiment: string): Promise<DataFile[]> {
  return dataFiles(`targets=${enc(object)}&experiments=${enc(experiment)}&provenances=${enc(prov)}`);
}

// The scans an object shows in one experiment: its own files, plus the original from the object that was scanned.
async function scansOf(object: string, experiment: string) {
  const prov = await provenanceUri(false);
  if (!prov) return [];
  const mine = await scanFiles(object, prov, experiment);
  const self = await compactUri(object);
  const elsewhere = new Set<string>();
  for (const f of mine) if (f.metadata?.scanned && (await compactUri(f.metadata.scanned)) !== self) elsewhere.add(f.metadata.scanned);
  const originals: DataFile[] = [];
  for (const o of elsewhere) originals.push(...(await scanFiles(o, prov, experiment)).filter((f) => f.metadata?.kind === "original"));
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
  }
  return [...scans.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export const handleScans: RouteHandler = async (req, res, { pathname, searchParams }) => {
  if (pathname !== "/api/scans" && !pathname.startsWith("/api/scans/")) return false;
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
    if (pathname === "/api/scans" && req.method === "GET") {
      need("object", "experiment");
      return reply(200, { scans: await scansOf(q("object"), q("experiment")) });
    }
    if (pathname === "/api/scans/content" && req.method === "GET") {
      need("id");
      // The description first: it gives the file's name, and a file this account may not see ends here.
      const d = (await authedGetOne(`/core/datafiles/${enc(q("id"))}/description`)).result;
      const bytes = await authedBytes(`/core/datafiles/${enc(q("id"))}`);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": bytes.length,
        "Content-Disposition": `attachment; filename="${String(d.filename ?? "file").replace(/[^\w.-]/g, "_")}"`,
        "X-Content-Type-Options": "nosniff",
      });
      return void res.end(bytes);
    }
    if (pathname === "/api/scans/file" && req.method === "POST") {
      need("experiment", "target", "scanned", "date", "scan", "kind");
      const kind = KINDS[q("kind")];
      if (!kind || !/^[\w-]+$/.test(q("scan"))) throw new OpenSilexError(400, "Unknown kind or scan name.");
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
      const prov = (await provenanceUri(true))!;
      const filename = `${q("scan")}.${kind.ext}`;
      const there = (await dataFiles(`targets=${enc(q("target"))}&experiments=${enc(q("experiment"))}&provenances=${enc(prov)}`)).some((f) => f.filename === filename);
      if (there) return reply(200, { skipped: true });
      const form = new FormData();
      form.append("description", JSON.stringify({
        rdf_type: kind.type, date: q("date"), target: q("target"),
        provenance: { uri: prov, experiments: [q("experiment")] },
        metadata: { kind: q("kind"), scan: q("scan"), scanned: q("scanned"), ...(q("kind") === "original" ? { sha256 } : {}) },
      }));
      form.append("file", new Blob([body]), filename);
      return reply(201, { id: String([(await authedPostForm("/core/datafiles", form)).result].flat()[0]) });
    }
    if (pathname === "/api/scans" && req.method === "DELETE") {
      need("experiment", "scanned", "scan");
      const prov = await provenanceUri(false);
      if (!prov) return reply(200, { deleted: 0 });
      const names = new Set(Object.values(KINDS).map((k) => `${q("scan")}.${k.ext}`));
      const scanned = await compactUri(q("scanned"));
      let deleted = 0;
      for (const f of await dataFiles(`experiments=${enc(q("experiment"))}&provenances=${enc(prov)}`)) {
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
