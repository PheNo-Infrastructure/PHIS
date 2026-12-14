import { authedGet, escapeRegex, respondOpenSilexErrors } from "../opensilex.ts";
import { accountKey, currentSession } from "../session.ts";
import type { RouteHandler } from "../http.ts";
import { readZip } from "../import/files.ts";
import { runImport } from "../import/run.ts";
import { createHash } from "node:crypto";
import { inspect, prepareForInspect, type Prepared } from "../import/inspect.ts";
import { forgetRemembered, latestOnly, Superseded } from "../import/gate.ts";
import { parseEdits } from "../import/edits.ts";
import { factorCatalogue, unitList } from "../import/factors.ts";

// ponytail: the whole upload is held in memory; fine for sheet exports, capped so a stray
// multi-GB scan archive is refused instead of exhausting the server. Raw files that come in the upload (a seed sort's photos)
// count too: about 5,000 of them; more than that has to be read in the browser (plugins.ts).
const MAX_UPLOAD = 100 * 1024 * 1024;
// Runs in progress, keyed by account and run id (a run id means nothing to another account), true once Stop was pressed. Only a run that
// started can be stopped, and it leaves the map when it ends, so a made-up id keeps nothing.
const runs = new Map<string, boolean>();
const RUN_ID = /^[\w-]{8,64}$/;
// The windows of the review ask many times about one upload (a page, a filter): it is prepared once and kept five minutes, per
// account, and the page asks again with the token instead of the file. At most two uploads are kept.
const inspected = new Map<string, { at: number; made: Prepared }>();
const KEEP = 5 * 60 * 1000;

// Both take the instrument's ZIP (or its CSV, with X-File-Name) as-is as the body, and optionally X-Import-Edits (the review's edits).
//   POST /api/import/plan[?sensorDevice=<sensor>=<device uri>…] -> what would be created or reused; writes nothing
//   POST /api/import/run?species=<uri>|newSpecies=<name>&device=<uri>[&device=<uri>…]&share=<public|private|group uri>&note=1
//                        &provenance=<uri>|newProvenance=<name>[&sensorDevice=<sensor>=<device uri>…]
//                                       -> writes it, streaming progress (species: for new germplasm; device: what made
//                                          the data; share: who sees a new experiment; note: keep a note of the import;
//                                          provenance: the general one the values go under; sensorDevice: each sensor's device)
//   GET  /api/import/factors            -> the factors in PHIS with their unit and levels (the review's factor chooser)
//   GET  /api/import/units              -> the units in PHIS (for a new factor's unit)
//   GET  /api/import/objects?q=<text>   -> scientific objects in PHIS whose name holds the text, at most 10 ({ id, name, type }[]; the review's "Match to existing objects")
//   GET  /api/import/experiments | germplasm -> the names in PHIS, for the review's search boxes ({ name, type }[])
export const handleImport: RouteHandler = async (req, res, { pathname, searchParams }) => {
  if (req.method === "GET" && (pathname === "/api/import/factors" || pathname === "/api/import/units")) {
    await respondOpenSilexErrors(res, async () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(pathname.endsWith("factors") ? await factorCatalogue() : await unitList()));
    });
    return true;
  }
  if (req.method === "GET" && (pathname === "/api/import/experiments" || pathname === "/api/import/germplasm")) {
    await respondOpenSilexErrors(res, async () => {
      const rows = (await authedGet(`/core/${pathname.endsWith("experiments") ? "experiments" : "germplasm"}?page_size=2000`)).result as Record<string, unknown>[];
      const names = rows.map((r) => ({ name: String(r.name ?? ""), type: String(r.rdf_type_name ?? "") })).filter((x) => x.name).sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(names));
    });
    return true;
  }
  if (req.method === "GET" && pathname === "/api/import/objects") {
    await respondOpenSilexErrors(res, async () => {
      const q = (searchParams.get("q") ?? "").trim().slice(0, 80);
      const rows = q ? ((await authedGet(`/core/scientific_objects?name=${encodeURIComponent(escapeRegex(q))}&page_size=10`)).result as Record<string, unknown>[]) : [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(rows.map((r) => ({ id: String(r.uri), name: String(r.name ?? r.uri), type: String(r.rdf_type_name ?? "") }))));
    });
    return true;
  }
  if (pathname === "/api/import/cancel" && req.method === "POST") {
    const key = accountKey(searchParams.get("runId") ?? "");
    if (runs.has(key)) runs.set(key, true);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
    return true;
  }
  const route = { "/api/import/plan": "plan", "/api/import/run": "run", "/api/import/inspect": "inspect" }[pathname];
  if (!route || req.method !== "POST") return false;
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  // The whole run uses the token it started with, so one about to expire would stop it halfway.
  const session = currentSession();
  if (route === "run" && session && session.expires - Date.now() / 1000 < 15 * 60) {
    reply(409, { error: "Your PHIS sign-in ends in less than 15 minutes. Log out and in again in PHIS, then import." });
    return true;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_UPLOAD) {
      reply(413, { error: `That file is over ${MAX_UPLOAD / 1024 / 1024} MB. Upload the export with the sheets (CSV), not the raw scans.` });
      return true;
    }
    chunks.push(chunk as Buffer);
  }
  const tokenOf = () => createHash("sha256").update(Buffer.concat(chunks)).update(String(req.headers["x-import-edits"] ?? "")).update(searchParams.getAll("sensorDevice").join("\n")).digest("hex");
  const remember = (token: string, made: Prepared) => {
    inspected.set(accountKey(token), { at: Date.now(), made });
    for (const old of [...inspected.keys()].slice(0, Math.max(0, inspected.size - 2))) inspected.delete(old);
  };
  const kept = (token: string) => { const k = inspected.get(accountKey(token)); return k && Date.now() - k.at < KEEP ? k : undefined; };
  if (route === "inspect" && searchParams.get("token")) { // asked again about an upload already prepared: no file, no new plan
    const k = kept(searchParams.get("token")!);
    if (!k) reply(410, { error: "The review was forgotten; reading the file again.", gone: true });
    else await respondOpenSilexErrors(res, async () => reply(200, { ...inspect(k.made, { kind: searchParams.get("kind") ?? "", q: searchParams.get("q") ?? "", flag: searchParams.get("flag") ?? "", day: searchParams.get("day") ?? "", page: Math.max(0, Number(searchParams.get("page")) || 0) }), token: searchParams.get("token") }));
    return true;
  }
  let files;
  try {
    const body = Buffer.concat(chunks);
    // A ZIP, or the export's CSV as it is (its name in X-File-Name: the plugin takes the experiment's name from it).
    const name = decodeURIComponent(String(req.headers["x-file-name"] ?? ""));
    if (name && !(body.length > 1 && body[0] === 0x50 && body[1] === 0x4b)) {
      if (!/\.csv$/i.test(name)) throw new Error("Upload the instrument's ZIP or its CSV file.");
      files = new Map([[name.split(/[\\/]/).pop()!, body]]);
    } else files = readZip(body);
  } catch (err) {
    reply(400, { error: err instanceof Error ? err.message : String(err) });
    return true;
  }
  // What the user changed in the review, as URL-encoded JSON (see edits.ts); both routes apply it before anything else.
  let edits;
  try {
    edits = parseEdits(req.headers["x-import-edits"] as string | undefined);
  } catch (err) {
    reply(400, { error: err instanceof Error ? err.message : String(err) });
    return true;
  }
  // sensorDevice=<sensor>=<device uri>: the sensor is everything before the first "=". The plan takes them too, so it counts
  // the values already in PHIS as the run will.
  const sensorDevices = Object.fromEntries(searchParams.getAll("sensorDevice").filter((p) => p.includes("=")).map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]).filter(([s, d]) => s && d));
  if (route === "inspect") {
    await respondOpenSilexErrors(res, async () => {
      const token = tokenOf();
      let k = kept(token);
      if (!k) { k = { at: Date.now(), made: await prepareForInspect(files, edits, sensorDevices) }; remember(token, k.made); }
      reply(200, { ...inspect(k.made, { kind: searchParams.get("kind") ?? "", q: searchParams.get("q") ?? "", flag: searchParams.get("flag") ?? "", day: searchParams.get("day") ?? "", page: Math.max(0, Number(searchParams.get("page")) || 0) }), token });
    });
    return true;
  }
  if (route === "plan") {
    // The plan's own preparation is kept, so the review's windows open without doing it again (inspectToken).
    await respondOpenSilexErrors(res, async () => {
      try { // one plan at a time per account, the newest first: a run of quick clicks in the review must not stack up work on PHIS
        const made = await latestOnly(() => prepareForInspect(files, edits, sensorDevices)), token = tokenOf();
        remember(token, made);
        reply(200, { ...made.prep.plan, inspectToken: token });
      } catch (err) {
        if (err instanceof Superseded) return reply(409, { error: err.message, superseded: true });
        throw err;
      }
    });
    return true;
  }
  // The run answers as NDJSON, one line per write ({"progress": …}), then {"result": …} or
  // {"error": …}. A refusal before the first write is still a plain error status. Closing the page
  // doesn't stop the run: the server finishes it.
  const runId = RUN_ID.test(searchParams.get("runId") ?? "") ? accountKey(searchParams.get("runId")!) : null;
  if (runId) runs.set(runId, false);
  let streaming = false;
  const line = (o: unknown) => res.write(JSON.stringify(o) + "\n");
  try {
    const result = await runImport(files, {
      species: searchParams.get("species") || undefined, newSpecies: searchParams.get("newSpecies") ?? undefined, devices: searchParams.getAll("device").filter(Boolean),
      share: searchParams.get("share") || undefined, note: searchParams.get("note") === "1", edits,
      provenance: searchParams.get("provenance") || undefined, newProvenance: searchParams.get("newProvenance") ?? undefined,
      sensorDevices, stop: () => !!runId && runs.get(runId) === true,
    }, (p) => {
      if (!streaming) { res.writeHead(200, { "Content-Type": "application/x-ndjson" }); streaming = true; }
      line({ progress: p });
    });
    if (!streaming) res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    line({ result });
    res.end();
  } catch (err) {
    if (!streaming) {
      await respondOpenSilexErrors(res, async () => { throw err; });
      return true;
    }
    line({ error: err instanceof Error ? err.message : String(err) });
    res.end();
  }
  finally { if (runId) runs.delete(runId); forgetRemembered(); } // what PHIS holds has changed: plans read it again
  return true;
};
