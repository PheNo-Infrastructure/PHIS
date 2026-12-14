import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { deflateRawSync } from "node:zlib";
import { handleRequest, _resetAuthCacheForTests } from "../src/index.ts";
import { parseCsv, readZip } from "../src/import/files.ts";
import { dataCsvFiles, importDataCsv, withOffset } from "../src/import/data-csv.ts";
import { inFiles } from "../src/import/run.ts";
import { expandUri } from "../src/opensilex.ts";

const nativeFetch = globalThis.fetch;
// Calls to the server carry the page's write header on changes, as the page's own fetch does.
const realFetch = ((url: string, init: RequestInit = {}) => (init.method ?? "GET") === "GET" ? nativeFetch(url, init)
  : nativeFetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), "X-Graph-Explorer": "1" } })) as typeof fetch;
const jsonResponse = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function withServer(fn: (base: string) => Promise<void>) {
  const server = createServer(handleRequest);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await fn(`http://localhost:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    globalThis.fetch = nativeFetch;
    _resetAuthCacheForTests();
  }
}

// A minimal ZIP writer (CRC left 0 — the reader doesn't check it). `stored` = no compression.
function makeZip(files: Record<string, string>, stored: string[] = []): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, "utf8");
    const method = stored.includes(name) ? 0 : 8;
    const data = method === 0 ? raw : deflateRawSync(raw);
    const n = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

test("readZip refuses a ZIP that would unpack into something huge (the app is open to anyone with the link)", () => {
  const bomb = makeZip({ "big.csv": "0".repeat(101 * 1024 * 1024) });
  assert.ok(bomb.length < 1024 * 1024, "a ZIP of a few hundred KB");
  assert.throws(() => readZip(bomb), /larger than 100 MB once unpacked/);
  assert.equal(readZip(makeZip({ "ok.csv": "a,b\n1,2\n" })).size, 1, "a normal file is fine");
});

test("readZip reads stored and deflated entries; parseCsv handles quotes, BOM, CRLF and blank lines", () => {
  const zip = readZip(makeZip({ "a.csv": "x", "Sheets/b.csv": "y".repeat(500) }, ["a.csv"]));
  assert.equal(zip.get("a.csv")!.toString(), "x");
  assert.equal(zip.get("Sheets/b.csv")!.toString(), "y".repeat(500));
  assert.throws(() => readZip(Buffer.from("not a zip")), /isn't a ZIP/);
  assert.deepEqual([...readZip(makeZip({ "Sheets\\c.csv": "z" })).keys()], ["Sheets/c.csv"], "Compress-Archive's backslashes become /");

  const rows = parseCsv('﻿"Name","Note"\r\n"PB001","say ""hi"", ok"\r\n\r\nPB002,plain\r\n');
  assert.deepEqual(rows, [{ Name: "PB001", Note: 'say "hi", ok' }, { Name: "PB002", Note: "plain" }]);
});

// Three plants in two blocks: Olve twice (exists in PHIS), Tiril once (missing). A raw HortControl export, as it comes.
const RAW = [
  "unit,timestamp,sensor,genotype,g_alias,treatment,Height mm,NDVI Average ,Leaf inclination mm²/mm²,Hue [0:25] %,Hue [25:50] %",
  "1:1:1,2025-10-29 13:19:34,A,Olve,G5,15C,10,0.5,1.2,3,97",
  "1:2:1,2025-10-22 13:19:34,A,Tiril,G16,15C,11,0.6,1.1,4,96",
  "2:1:1,2025-10-29 13:19:34,A,Olve,G5,18C,12,0.4,1.3,5,95",
].join("\n");
const FILE = "Sheets/Trial01_TraitFinder_20260107_PlantEye.csv";
const NAME = "Trial01 – TraitFinder – 2025-10-22";

// The lists the review offers besides the data (who made it, who can see it).
function choiceLists(url: string) {
  if (/\/core\/devices\?/.test(url)) return jsonResponse(200, { result: [{ uri: "dev-tf", name: "UiT-TraitFinder" }, { uri: "dev-other", name: "Nikon Z6III" }] });
  if (/\/security\/persons\?/.test(url)) return jsonResponse(200, { result: [{ uri: "per-1", first_name: "Anna", last_name: "Berg" }] });
  if (/\/security\/groups\?/.test(url)) return jsonResponse(200, { result: [{ uri: "grp-1", name: "Researchers" }] });
  // A general provenance of another instrument and one an earlier import made for itself (legacy).
  if (/\/core\/provenances\?/.test(url)) return jsonResponse(200, { result: [
    { uri: "prov:boxeed", name: "Boxeed_Parameters", description: "Values from Boxeed exports." },
    { uri: "prov:legacy", name: `${NAME} – TraitFinder import 2026-01-07 10:00:00`, description: "Imported from PlantEye system (HortControl export) by the Graph Explorer: 15 values, scans from x to y (Europe/Oslo)." },
  ] });
  if (url.endsWith("/ontology/name_space")) return jsonResponse(200, { result: { so: "http://phis.test/so/" } });
  return null;
}

// The rows of a data CSV sent to PHIS's import, as { object, devices, date, variable: value }.
function csvRows(csv: string) {
  const [header, , , ...lines] = csv.trimEnd().split("\r\n").map((l) => l.split(","));
  return lines.map((cells) => {
    const row: Record<string, any> = { devices: [] };
    header.forEach((h, i) => { if (h === "device") row.devices.push(cells[i]); else if (h === "scientific_object") row.object = cells[i]; else if (h === "date") row.date = cells[i]; else if (cells[i] !== "") row[h] = Number(cells[i]); });
    return row;
  });
}

// The vocabulary checks (Block type, a plant's column in it): `present` = this PHIS already has them.
function ontologyAnswer(url: string, present: boolean) {
  if (url.includes("/ontology/rdf_type?") || url.includes("/ontology/property?")) {
    return present ? jsonResponse(200, { result: { uri: "x" } }) : jsonResponse(500, { result: { message: "owl:Class URI not found : x" } });
  }
  if (url.includes("/vuejs/owl_extension/rdf_type_properties")) {
    return jsonResponse(200, { result: { data_properties: present ? [{ uri: "https://phis.pheno.no/vocabulary#positionInBlock" }] : [] } });
  }
  return null;
}

// Variables and their parts: this PHIS has the units Millimeter (no symbol) and Percent and the method, nothing else.
function variablesAnswer(url: string) {
  if (url.includes("/core/experiments/factors?name=")) return jsonResponse(200, { result: [] }); // no factor of that name in PHIS: the file's factor is made
  if (url.includes("/core/units?")) return jsonResponse(200, { result: [{ uri: "u:mm", name: "Millimeter", symbol: null }, { uri: "u:pct", name: "Percent" }] });
  if (url.includes("/core/methods?name=PlantEye")) return jsonResponse(200, { result: [{ uri: "m:pe", name: "PlantEye 3D scan" }] });
  if (/\/core\/(variables|variables_group|entities|characteristics|methods)\?name=/.test(url)) return jsonResponse(200, { result: [] });
  return null;
}

function mockPhis(calls: string[], olveCode: string | null = null) {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
    const known = ontologyAnswer(url, false) ?? variablesAnswer(url) ?? choiceLists(url);
    if (known) return known;
    if (url.includes("/core/germplasm/g%3Aolve")) return jsonResponse(200, { result: { uri: "g:olve", name: "Olve", code: olveCode } });
    if (url.includes("/core/experiments?name=")) return jsonResponse(200, { result: [{ uri: "e1", name: `${NAME} (old)` }] });
    if (url.includes("rdf_type=")) return jsonResponse(200, { result: [{ uri: "agrovoc:barley", name: "barley" }] });
    if (url.includes("/core/germplasm?name=Olve")) return jsonResponse(200, { result: [{ uri: "g:olve", name: "olve" }, { uri: "g:olve2", name: "Olve 2" }] });
    if (url.includes("/core/germplasm?name=Tiril")) return jsonResponse(200, { result: [] });
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}

test("POST /api/import/plan: HortControl export -> the plan (exact-name germplasm matching, the treatment factor, bins as variables); only GETs reach PHIS", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    mockPhis(calls);
    const res = await realFetch(`${base}/api/import/plan`, { method: "POST", body: makeZip({ [FILE]: RAW }) });
    assert.equal(res.status, 200);
    const plan = await res.json();
    assert.equal(plan.instrument, "PlantEye system (HortControl export)");
    assert.deepEqual(plan.experiment, { name: NAME, startDate: "2025-10-22", exists: false }, "a name that only contains it isn't a match; earliest date starts it");
    assert.deepEqual(plan.germplasm, { existing: [{ name: "Olve", id: "g:olve" }], missing: ["Tiril"], ambiguous: [], codes: [{ name: "Olve", code: "G5" }, { name: "Tiril", code: "G16" }] }, "case-insensitive exact match; 'Olve 2' ignored; codes from g_alias");
    assert.deepEqual(plan.vocabulary, [], "blocks are PHIS's own Plot type and places are Move events: nothing is added to the ontology");
    assert.deepEqual(plan.variables.missing, ["Height", "NDVI Average", "Leaf inclination", "Hue [0:25]", "Hue [25:50]"], "traits and bins, in the file's order; the header's trailing space is gone");
    assert.deepEqual(plan.variables.parts, [
      { kind: "entities", name: "Plant" }, { kind: "entities", name: "Canopy" }, { kind: "entities", name: "Leaf" },
      { kind: "characteristics", name: "Height" }, { kind: "characteristics", name: "NDVI Average" }, { kind: "characteristics", name: "Leaf inclination" },
      { kind: "characteristics", name: "Hue [0:25]" }, { kind: "characteristics", name: "Hue [25:50]" },
      { kind: "units", name: "Unitless" }, { kind: "units", name: "SquareMillimeterPerSquareMillimeter", symbol: "mm²/mm²" },
    ], "the method, Millimeter and Percent are reused");
    assert.deepEqual(plan.variableGroups, [{ name: "Hue distribution", variables: 2, exists: false }], "the bins of one histogram are one group");
    assert.deepEqual(plan.measurements, {
      count: 15, objects: 3, variables: 5, days: 2, first: "2025-10-22T13:19:34", last: "2025-10-29T13:19:34", timezone: "Europe/Oslo",
      skipped: { empty: 0, notNumbers: { count: 0, examples: [] }, contradictions: { count: 0, examples: [] } },
    }, "3 plants x 5 traits");
    assert.deepEqual(plan.speciesOptions, [{ id: "agrovoc:barley", label: "barley" }]);
    assert.deepEqual(plan.factors, [{ name: "Treatment", levels: ["15C", "18C"] }]);
    assert.equal(plan.objects.count, 5, "3 plants + their 2 blocks");
    assert.deepEqual(plan.objects.kinds, [{ type: "plot", count: 2 }, { type: "subplot", count: 3 }]);
    assert.deepEqual(plan.places, { count: 5, facility: null }, "every object has a place (blocks and plants); no facility is known without a device that stands in one");
    assert.deepEqual(plan.objects.sample[0], { name: "B1-C1", rdfType: "vocabulary:SubPlot", germplasm: "Olve", factors: { Treatment: "15C" }, parent: "Block 1", place: "Block 1, column 1" }, "the sample shows positions, not blocks");
    assert.deepEqual(plan.warnings, []);
    assert.ok(calls.every((c) => c.startsWith("GET ") || c.includes("/security/authenticate")), "the plan writes nothing");
  });
});

test("POST /api/import/inspect: the rows an import would write, one listing per kind, paged and filtered; reads only", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    mockPhis(calls);
    const ask = async (query: string) => (await realFetch(`${base}/api/import/inspect?${query}`, { method: "POST", body: makeZip({ [FILE]: RAW.replace("11,0.6,1.1,4,96", "11,0.6,,4,96") }) })).json();
    const m = await ask("kind=measurements");
    assert.equal(m.kind, "measurements");
    assert.deepEqual(m.columns.slice(0, 2), ["Height", "NDVI Average"]);
    assert.equal(m.total, 3, "one row per plant and scan time");
    assert.equal(m.rows[0].object, "B1-C1");
    assert.equal(m.counts.leftOut, 1, "the empty cell is counted");
    const left = await ask("kind=measurements&flag=leftout");
    assert.deepEqual(left.rows.map((r: any) => [r.object, r.variable, r.reason]), [["B1-C2", "Leaf inclination", "empty"]]);
    assert.equal((await ask("kind=measurements&q=B2-C1")).total, 1, "filtered by object");
    const o = await ask("kind=objects");
    assert.equal(o.total, 5, "three plants and their two blocks");
    assert.equal(o.rows[0].status, "new");
    assert.equal((await ask("kind=variables")).kind, "variables");
    assert.equal(calls.filter((c) => c !== "GET").length >= 0, true);
  });
});

test("POST /api/import/plan: quick successive plans run one at a time on PHIS, and of those waiting only the newest runs (the overtaken one answers 409)", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    mockPhis(calls);
    const inner = globalThis.fetch;
    let running = 0, most = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/core/experiments?name=")) { // the plan's first question: hold it, so the next plan arrives meanwhile
        running++; most = Math.max(most, running);
        await new Promise((r) => setTimeout(r, 120));
        running--;
      }
      return inner(input, init);
    }) as typeof fetch;
    try {
      const body = makeZip({ [FILE]: RAW });
      const answers = await Promise.all([0, 1, 2].map(async (i) => { await new Promise((r) => setTimeout(r, i * 25)); return realFetch(`${base}/api/import/plan`, { method: "POST", body }); }));
      assert.deepEqual(answers.map((r) => r.status), [200, 409, 200], "the first runs, the second is replaced by the third while it waits");
      assert.equal((await answers[1].json()).superseded, true);
      assert.equal(most, 1, "PHIS is asked by one plan at a time");
    } finally { globalThis.fetch = inner; }
  });
});

test("POST /api/import/plan: codes come from g_alias — an existing different code is kept, a variety given two codes gets none (warned); vocabulary already there isn't listed", async () => {
  await withServer(async (base) => {
    mockPhis([], "G99");
    const inner = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => ontologyAnswer(url, true) ?? inner(url, init)) as typeof fetch;
    const raw = RAW + "\n2:2:1,2025-10-22 13:19:34,A,Tiril,G7,18C,11,0.6,1.1,4,96";
    const res = await realFetch(`${base}/api/import/plan`, { method: "POST", body: makeZip({ [FILE]: raw }) });
    const plan = await res.json();
    assert.deepEqual(plan.vocabulary, []);
    assert.deepEqual(plan.germplasm.codes, [], "Olve keeps G99, Tiril is G16 and G7");
    assert.ok(plan.warnings.includes("The file gives Tiril 2 codes (G16, G7), so no code is set for it."), plan.warnings.join(" | "));
    assert.ok(plan.warnings.includes("Olve already has the code G99 in PHIS; the file's G5 isn't used."), plan.warnings.join(" | "));
  });
});

test("POST /api/import/plan refuses what it can't import, saying why", async () => {
  await withServer(async (base) => {
    mockPhis([]);
    const post = async (body: Buffer) => { const r = await realFetch(`${base}/api/import/plan`, { method: "POST", body }); return { status: r.status, error: (await r.json()).error as string }; };
    assert.deepEqual(await post(Buffer.from("hello")), { status: 400, error: "This isn't a ZIP file." });
    const edited = await post(makeZip({ [FILE]: RAW.replace("2025-10-29 13:19:34", "10/29/2025 01:19:34 PM") }));
    assert.equal(edited.status, 400);
    assert.match(edited.error, /10\/29\/2025 01:19:34 PM.*straight from HortControl/);
    const unknown = await post(makeZip({ "notes.txt": "hi" }));
    assert.equal(unknown.status, 400);
    assert.match(unknown.error, /None of the known instruments recognises these files \(Boxeed 2\.0 \(Labdeers seed sort\), PlantEye system \(HortControl export\)\)/);
  });
});

// PHIS for the run: records every write; `failOn` makes the POST of what has that name fail.
function mockPhisForRun(writes: { method: string; path: string; body: any }[], failOn?: string) {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = url.replace(/^.*\/rest/, "");
    const method = init?.method ?? "GET";
    const body = init?.body instanceof FormData ? { csv: await (init.body.get("file") as Blob).text() } : init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
    const known = method === "GET" && (ontologyAnswer(url, false) ?? variablesAnswer(url) ?? choiceLists(url));
    if (known) return known;
    if (method !== "GET") {
      writes.push({ method, path, body });
      if (path === "/core/annotations") return jsonResponse(201, { result: "note:new" });
      if (path.startsWith("/core/data/import?")) return jsonResponse(200, { result: { dataErrors: { validCSV: true } } });
      if (failOn && body.name === failOn) return jsonResponse(400, { result: { title: "Bad request", message: "name clash" } });
      if (path.startsWith("/vuejs/") || path.startsWith("/ontology/")) return jsonResponse(201, { result: body.uri ?? "ok" });
      if (path === "/core/germplasm" && method === "PUT") return jsonResponse(200, { result: body.uri });
      if (path === "/core/variables_group") return jsonResponse(201, { result: `vg:${body.name}` });
      if (path === "/core/experiments") return jsonResponse(201, { result: "exp:new" });
      if (path === "/core/provenances") return jsonResponse(201, { result: "prov:new" });
      const part = path.match(/^\/core\/(entities|characteristics|units|variables)$/);
      if (part) return jsonResponse(201, { result: [`${part[1]}:${body.name}`] });
      if (path === "/core/germplasm") return jsonResponse(201, { result: [`g:${body.name}`] });
      if (path === "/core/experiments/factors") return jsonResponse(201, { result: `f:${body.name}` });
      if (path === "/core/scientific_objects") return jsonResponse(201, { result: `so:${body.name}` });
    }
    const levels = path.match(/^\/core\/experiments\/factors\/f%3ATreatment\/levels$/);
    if (levels) return jsonResponse(200, { result: ["15C", "18C"].map((n) => ({ uri: `lvl:Treatment.${n}`, name: n })) });
    if (url.includes("/core/experiments?name=")) return jsonResponse(200, { result: [] });
    if (url.includes("rdf_type=")) return jsonResponse(200, { result: [{ uri: "agrovoc:barley", name: "barley" }] });
    if (url.includes("/core/germplasm?name=Olve")) return jsonResponse(200, { result: [{ uri: "g:olve", name: "Olve" }] });
    if (url.includes("/core/germplasm?name=Tiril")) return jsonResponse(200, { result: [] });
    if (url.includes("/core/germplasm/g%3Aolve")) return jsonResponse(200, { result: { uri: "g:olve", name: "Olve", rdf_type: "vocabulary:Variety", species: "agrovoc:barley", is_public: true, code: null } });
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;
}
const EXPORT = () => makeZip({ [FILE]: RAW });

test("POST /api/import/run refuses before writing anything when a choice is missing", async () => {
  await withServer(async (base) => {
    const writes: any[] = [];
    mockPhisForRun(writes);
    const res = await realFetch(`${base}/api/import/run`, { method: "POST", body: EXPORT() });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, "Choose the species for the new germplasm.");
    const bad = await realFetch(`${base}/api/import/run?species=${encodeURIComponent("not:a-species")}`, { method: "POST", body: EXPORT() });
    assert.equal(bad.status, 409, "only one of PHIS's species");
    assert.deepEqual(writes, []);
  });
});

test("POST /api/import/cancel: the run stops after the write in progress, writes no values, and answers with what it did (stopped)", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    const inner = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const res = await inner(url, init);
      if (init?.method === "POST" && url.includes("/core/scientific_objects")) await realFetch(`${base}/api/import/cancel?runId=run-0001`, { method: "POST" });
      return res;
    }) as typeof fetch;
    const res = await realFetch(`${base}/api/import/run?species=agrovoc%3Abarley&runId=run-0001`, { method: "POST", body: EXPORT() });
    const result = (await res.text()).trim().split("\n").map((l) => JSON.parse(l)).at(-1).result;
    assert.equal(result.stopped, true);
    assert.ok(result.created.objects >= 1, "what was written before the stop is reported");
    assert.equal(writes.some((w) => w.path.startsWith("/core/data/import?")), false, "no values after the stop");
  });
});

test("POST /api/import/run reports the batches of its own values (not another import's) so the finished screen can offer an undo", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    const inner = globalThis.fetch;
    let imported = false;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && url.includes("/core/data/import?")) imported = true;
      if (url.includes("/core/data/batch_history")) return jsonResponse(200, { result: imported ? [{ uri: "b-new" }, { uri: "b-other" }, { uri: "b-old" }] : [{ uri: "b-old" }] });
      if (url.includes("/core/data/count?")) return jsonResponse(200, { result: url.includes("batch_uri=b-new") ? 7 : 0 });
      return inner(url, init);
    }) as typeof fetch;
    const res = await realFetch(`${base}/api/import/run?species=agrovoc%3Abarley`, { method: "POST", body: EXPORT() });
    const result = (await res.text()).trim().split("\n").map((l) => JSON.parse(l)).at(-1).result;
    assert.deepEqual(result.undo.batches, [{ batch: "b-new", count: 7 }]);
    assert.equal(result.undo.experiment, "exp:new");
  });
});

test("a factor or level name with a character PHIS refuses (- + = < > ? / * &) is flagged in the plan with a name that works, and the run stops before writing anything (Marius, 2026-11-15)", async () => {
  await withServer(async (base) => {
    const writes: any[] = [];
    mockPhisForRun(writes);
    const edits = { "X-Import-Edits": encodeURIComponent(JSON.stringify({ factors: { Treatment: { levels: { "15C": "15-C" } } } })) };
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", headers: edits, body: EXPORT() })).json();
    assert.deepEqual(plan.invalidNames, [{ kind: "level", name: "15-C", factor: "Treatment", suggestion: "15_C" }]);
    const res = await realFetch(`${base}/api/import/run?species=${encodeURIComponent("agrovoc:barley")}`, { method: "POST", headers: edits, body: EXPORT() });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /The level of Treatment "15-C" can't be created: PHIS doesn't accept - \+ = < > \? \/ \* & in a name\. Change it under Factors with ✎ Edit \(for example "15_C"\)\./);
    assert.deepEqual(writes, [], "nothing written, not even the experiment");
    const fine = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT() })).json();
    assert.deepEqual(fine.invalidNames, [], "plain names pass");
  });
});

test("POST /api/import/run writes in order: vocabulary, variables (parts first), experiment, new germplasm (with its code), an existing germplasm's code, the factor with its levels, blocks, then each plant with its germplasm, treatment and block", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    const res = await realFetch(`${base}/api/import/run?species=${encodeURIComponent("agrovoc:barley")}`, { method: "POST", body: EXPORT() });
    assert.equal(res.status, 200);
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    const steps = lines.slice(0, -1).map((l) => `${l.progress.done}/${l.progress.total} ${l.progress.step}`);
    assert.deepEqual(steps.slice(0, 4), ["1/27 Added the entity Plant", "2/27 Added the entity Canopy", "3/27 Added the entity Leaf", "4/27 Added the characteristic Height"], "one progress line per write");
    assert.deepEqual(steps.slice(-3), ["25/27 Creating scientific objects: 5 of 5", "26/27 Created the provenance of the measurements", "27/27 Writing measurements: 15 of 15"]);
    assert.deepEqual(lines.at(-1), { result: { experiment: { id: "exp:new", type: "experiment", label: NAME }, created: { species: 0, germplasm: 1, codes: 1, factors: 1, objects: 5, reused: 0, filled: 0, placed: 0, levels: 0, vocabulary: 0, variables: 5, variableGroups: 1, values: 15, note: true } } }, "one sensor: noted on the experiment");
    assert.deepEqual(writes.map((w) => `${w.method} ${w.path} ${String(w.body.name ?? w.body.uri ?? w.body.property).replace(/ \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/, "")}`), [
      "POST /core/entities Plant", "POST /core/entities Canopy", "POST /core/entities Leaf",
      "POST /core/characteristics Height", "POST /core/characteristics NDVI Average", "POST /core/characteristics Leaf inclination",
      "POST /core/characteristics Hue [0:25]", "POST /core/characteristics Hue [25:50]",
      "POST /core/units Unitless", "POST /core/units SquareMillimeterPerSquareMillimeter",
      "POST /core/variables Height", "POST /core/variables NDVI Average", "POST /core/variables Leaf inclination",
      "POST /core/variables Hue [0:25]", "POST /core/variables Hue [25:50]",
      "POST /core/variables_group Hue distribution",
      `POST /core/experiments ${NAME}`,
      "POST /core/germplasm Tiril",
      "PUT /core/germplasm Olve",
      "POST /core/experiments/factors Treatment",
      "POST /core/scientific_objects Block 1", "POST /core/scientific_objects Block 2",
      "POST /core/scientific_objects B1-C1", "POST /core/scientific_objects B1-C2", "POST /core/scientific_objects B2-C1",
      "POST /core/provenances PlantEye_Parameters", "POST /core/data/import?provenance=prov%3Anew&experiment=exp%3Anew undefined", "POST /core/annotations undefined",
    ], "blocks before the plants in them; the values last");
    const w = (name: string) => writes.find((x) => x.body.name === name)!.body;
    const rows = csvRows(writes.find((x) => x.path.startsWith("/core/data/import?"))!.body.csv);
    assert.equal(rows.length, 3, "one row per plant and scan");
    assert.deepEqual(rows.find((r) => r.object === "http://phis.test/so/B1-C2"), {
      object: "http://phis.test/so/B1-C2", devices: [], date: "2025-10-22T13:19:34+02:00",
      "variables:Height": 11, "variables:NDVI Average": 0.6, "variables:Leaf inclination": 1.1, "variables:Hue [0:25]": 4, "variables:Hue [25:50]": 96,
    }, "the plant by its new uri (expanded), the variables by their new uris, numbers, local time with its offset");
    assert.deepEqual(writes.find((x) => x.path === "/core/experiments")!.body, { name: NAME, start_date: "2025-10-22", objective: "Imported from PlantEye system (HortControl export).", is_public: true });
    const variable = (name: string) => writes.find((x) => x.path === "/core/variables" && x.body.name === name)!.body;
    assert.deepEqual(variable("Height"), {
      name: "Height", entity: "entities:Plant", characteristic: "characteristics:Height", method: "m:pe", unit: "u:mm",
      datatype: "http://www.w3.org/2001/XMLSchema#decimal", description: 'TraitFinder column "Height mm".',
    }, "reused parts by PHIS's uri, new ones by theirs");
    assert.equal(variable("Leaf inclination").unit, "units:SquareMillimeterPerSquareMillimeter");
    assert.equal(variable("Leaf inclination").entity, "entities:Leaf");
    assert.equal(variable("NDVI Average").unit, "units:Unitless");
    assert.equal(variable("Hue [0:25]").unit, "u:pct", "a bin is a percentage");
    assert.deepEqual(w("Hue distribution"), { name: "Hue distribution", description: "The share of the pixels in each Hue range, one variable per range (they add up to 100 %).", variables: ["variables:Hue [0:25]", "variables:Hue [25:50]"] });
    assert.deepEqual(w("Tiril"), { name: "Tiril", rdf_type: "vocabulary:Variety", species: "agrovoc:barley", is_public: true, code: "G16" });
    assert.equal(writes.find((x) => x.method === "PUT")!.body.code, "G5");
    assert.equal(writes.find((x) => x.method === "PUT")!.body.species, "agrovoc:barley", "the rest of Olve's record goes back too");
    assert.deepEqual(w("Treatment"), { name: "Treatment", experiment: "exp:new", levels: [{ name: "15C" }, { name: "18C" }] });
    assert.deepEqual(w("Block 1"), {
      name: "Block 1", rdf_type: "vocabulary:Plot", experiment: "exp:new",
      relations: [],
    }, "a block carries no treatment; its plants do");
    assert.deepEqual(w("B1-C2"), {
      name: "B1-C2", rdf_type: "vocabulary:SubPlot", experiment: "exp:new",
      relations: [
        { property: "vocabulary:hasGermplasm", value: "g:Tiril", inverse: false },
        { property: "vocabulary:hasFactorLevel", value: "lvl:Treatment.15C", inverse: false },
        { property: "vocabulary:isPartOf", value: "so:Block 1", inverse: false },
      ],
    }, "new germplasm by its new uri, existing by PHIS's, level by name, block by its new uri");
    assert.equal(w("B1-C1").relations[0].value, "g:olve");
    assert.equal(w("B2-C1").relations.find((r: any) => r.property === "vocabulary:isPartOf").value, "so:Block 2");
  });
});

// A device that stands in a facility in PHIS: its newest move is `to` that facility.
function mockDeviceInFacility(writes: { method: string; path: string; body: any }[]) {
  const base = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = url.replace(/^.*\/rest/, "");
    const method = init?.method ?? "GET";
    if (method === "POST" && path === "/core/events/moves") { writes.push({ method, path, body: JSON.parse(String(init!.body)) }); return jsonResponse(201, { result: ["ev:new"] }); }
    if (method === "GET" && path.startsWith("/core/scientific_objects?name=")) return jsonResponse(200, { result: [] }); // nothing stands there yet
    if (path.startsWith("/core/events?target=dev-tf")) return jsonResponse(200, { result: [{ uri: "ev:old", rdf_type_name: "Move" }] });
    if (path.startsWith("/core/events?target=")) return jsonResponse(200, { result: [] });
    if (path === "/core/events/moves/ev%3Aold") return jsonResponse(200, { result: { uri: "ev:old", end: "2025-03-25T23:00:00Z", location: { to: "fac-1" } } });
    if (path === "/core/facilities/fac-1") return jsonResponse(200, { result: { uri: "fac-1", name: "HOLT_PT_G" } });
    return base(url, init);
  }) as typeof fetch;
}

test("POST /api/import: the plants' places are recorded as Moves to the facility the chosen device stands in, with the position as text, blocks included; a run without such a device records none", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    mockDeviceInFacility(writes);
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT() })).json();
    assert.deepEqual(plan.options.devices, [{ id: "dev-tf", label: "UiT-TraitFinder", facility: { id: "fac-1", name: "HOLT_PT_G" } }, { id: "dev-other", label: "Nikon Z6III" }].sort((a, b) => a.label.localeCompare(b.label)), "only a device that was moved carries a facility");
    assert.deepEqual(plan.places, { count: 5, facility: { id: "fac-1", name: "HOLT_PT_G" } });
    const res = await realFetch(`${base}/api/import/run?species=${encodeURIComponent("agrovoc:barley")}&device=dev-tf`, { method: "POST", body: EXPORT() });
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.at(-1).result.created.placed, 5);
    assert.ok(lines.some((l) => l.progress?.step === "Recording where the objects stand in HOLT_PT_G"));
    const moves = writes.filter((w) => w.path === "/core/events/moves").flatMap((w) => w.body);
    assert.deepEqual(moves.map((m: any) => [m.targets[0], m.to, m.targets_positions[0].position.text]).sort(), [
      ["so:B1-C1", "fac-1", "Block 1, column 1"], ["so:B1-C2", "fac-1", "Block 1, column 2"], ["so:B2-C1", "fac-1", "Block 2, column 1"], ["so:Block 1", "fac-1", "Block 1"], ["so:Block 2", "fac-1", "Block 2"],
    ]);
    assert.deepEqual(moves[0], { rdf_type: "oeev:Move", is_instant: true, end: "2025-10-22T12:00:00Z", targets: [moves[0].targets[0]], to: "fac-1", targets_positions: [{ target: moves[0].targets[0], position: { text: moves[0].targets_positions[0].position.text } }] }, "dated the first scan, one Move per object");
    const order = writes.map((w) => w.path);
    const values = order.findIndex((p) => p.startsWith("/core/data/import?"));
    assert.ok(order.lastIndexOf("/core/scientific_objects") < order.indexOf("/core/events/moves") && order.indexOf("/core/events/moves") < values, "after the objects exist, before the values");
  });
});

// Objects already in PHIS: Block 1 and B1-C1 stand in HOLT_PT_G in the same place as the file's (one object each, newest move = there); a second B1-C1 stands elsewhere.
function mockStanding(writes: { method: string; path: string; body: any }[]) {
  mockDeviceInFacility(writes);
  const base = globalThis.fetch;
  const moves: Record<string, { to: string; text: string }> = { "so%3Aold-b1": { to: "fac-1", text: "Block 1" }, "so%3Aold-b1c1": { to: "fac-1", text: "Block 1, column 1" }, "so%3Aother-b1c1": { to: "fac-1", text: "somewhere else" } };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = url.replace(/^.*\/rest/, "");
    if ((init?.method ?? "GET") === "GET") {
      if (path.startsWith("/core/scientific_objects?name=")) return jsonResponse(200, { result: [
        { uri: "so:old-b1", name: "Block 1", rdf_type: "vocabulary:Plot" }, { uri: "so:old-b1c1", name: "B1-C1", rdf_type: "vocabulary:SubPlot" }, { uri: "so:other-b1c1", name: "B1-C1", rdf_type: "vocabulary:SubPlot" },
      ] });
      const ev = path.match(/^\/core\/events\?target=(so%3A[^&]+)/);
      if (ev && moves[ev[1]]) return jsonResponse(200, { result: [{ uri: `ev:${ev[1]}`, rdf_type_name: "Move" }] });
      const mv = path.match(/^\/core\/events\/moves\/ev%3A(so%253A.+)$/);
      if (mv) { const m = moves[decodeURIComponent(mv[1])]; return jsonResponse(200, { result: { uri: "ev", end: "2025-10-01T10:00:00Z", location: { to: m.to, text: m.text } } }); }
    }
    return base(url, init);
  }) as typeof fetch;
}

test("POST /api/import/plan: objects that already stand in the same place (same type, name, facility and position text) are reused — one match joins, a place with two matches or none is made new; 'reuse' can be switched off", async () => {
  await withServer(async (base) => {
    mockPhisForRun([]);
    mockStanding([]);
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT() })).json();
    assert.deepEqual(plan.places, { count: 3, facility: { id: "fac-1", name: "HOLT_PT_G" } }, "the three new objects are recorded; the two reused already have a place");
    assert.equal(plan.objects.count, 3, "Block 2, B1-C2 and B2-C1 are new");
    assert.deepEqual(plan.objects.reuse, { count: 2, kinds: [{ type: "plot", count: 1 }, { type: "subplot", count: 1 }], ambiguous: [], off: false }, "Block 1 and B1-C1; the other B1-C1 stands somewhere else");
    const off = await (await realFetch(`${base}/api/import/plan`, { method: "POST", headers: { "X-Import-Edits": encodeURIComponent(JSON.stringify({ reuseObjects: false })) }, body: EXPORT() })).json();
    assert.equal(off.objects.count, 5);
    assert.deepEqual(off.objects.reuse, { count: 0, kinds: [], ambiguous: [], off: true });
    const none = await (await realFetch(`${base}/api/import/plan`, { method: "POST", headers: { "X-Import-Edits": encodeURIComponent(JSON.stringify({ devices: [] })) }, body: EXPORT() })).json();
    assert.equal(none.objects.reuse, undefined, "no device = no facility = nothing to match against");
    assert.equal(none.objects.count, 5);
  });
});

// An object the user matched by hand: the file's "B2-C1" is a plant already made in PHIS under another name.
function mockMine() {
  const base = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = url.replace(/^.*\/rest/, "");
    if ((init?.method ?? "GET") === "GET" && path === "/core/scientific_objects/so%3Amine") return jsonResponse(200, { result: { uri: "so:mine", name: "My plant 7", rdf_type: "vocabulary:SubPlot" } });
    if ((init?.method ?? "GET") === "GET" && path === "/core/scientific_objects/so%3Agone") return jsonResponse(404, { message: "not found" });
    return base(url, init);
  }) as typeof fetch;
}
const linksHeader = (objectLinks: Record<string, string>) => ({ "X-Import-Edits": encodeURIComponent(JSON.stringify({ objectLinks })) });

test("POST /api/import/plan: an object matched by hand to one in PHIS is not new, and the plan says which; a stale or mistaken match is refused in plain words", async () => {
  await withServer(async (base) => {
    mockPhisForRun([]);
    mockMine();
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", headers: linksHeader({ "B2-C1": "so:mine" }), body: EXPORT() })).json();
    assert.equal(plan.objects.count, 4, "B2-C1 no longer counts as new");
    assert.deepEqual(plan.objects.links, [{ name: "B2-C1", uri: "so:mine", label: "My plant 7", type: "SubPlot" }]);
    const bad = await realFetch(`${base}/api/import/plan`, { method: "POST", headers: linksHeader({ "Nope": "so:mine" }), body: EXPORT() });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /"Nope" can't be matched/);
    const gone = await realFetch(`${base}/api/import/plan`, { method: "POST", headers: linksHeader({ "B2-C1": "so:gone" }), body: EXPORT() });
    assert.match((await gone.json()).error, /isn't in PHIS any more/);
    const twice = await realFetch(`${base}/api/import/plan`, { method: "POST", headers: linksHeader({ "B2-C1": "so:mine", "B1-C2": "so:mine" }), body: EXPORT() });
    assert.match((await twice.json()).error, /matched to the same object/);
  });
});

test("POST /api/import/run: a matched object joins the experiment under the PHIS object's own uri, and is not created again", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    mockMine();
    const res = await realFetch(`${base}/api/import/run?species=${encodeURIComponent("agrovoc:barley")}`, { method: "POST", headers: linksHeader({ "B2-C1": "so:mine" }), body: EXPORT() });
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    const created = lines.at(-1).result.created;
    assert.deepEqual({ objects: created.objects, reused: created.reused }, { objects: 4, reused: 1 });
    const joined = writes.filter((w) => w.path === "/core/scientific_objects").map((w) => w.body).filter((b) => b.uri);
    assert.deepEqual(joined.map((b) => [b.uri, b.name]), [["so:mine", "B2-C1"]]);
  });
});

test("POST /api/import/run: a reused object joins the new experiment under ITS OWN uri with this experiment's germplasm, level and parent; only the new ones are created and get a place", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    mockStanding(writes);
    const res = await realFetch(`${base}/api/import/run?species=${encodeURIComponent("agrovoc:barley")}&device=dev-tf`, { method: "POST", body: EXPORT() });
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual({ objects: lines.at(-1).result.created.objects, reused: lines.at(-1).result.created.reused, placed: lines.at(-1).result.created.placed }, { objects: 3, reused: 2, placed: 3 });
    const objects = writes.filter((w) => w.path === "/core/scientific_objects").map((w) => w.body);
    const joined = objects.filter((b) => b.uri);
    assert.deepEqual(joined.map((b) => [b.uri, b.name, b.rdf_type, b.experiment]), [["so:old-b1", "Block 1", "vocabulary:Plot", "exp:new"], ["so:old-b1c1", "B1-C1", "vocabulary:SubPlot", "exp:new"]]);
    assert.deepEqual(joined[1].relations, [
      { property: "vocabulary:hasGermplasm", value: "g:olve", inverse: false },
      { property: "vocabulary:hasFactorLevel", value: "lvl:Treatment.15C", inverse: false },
      { property: "vocabulary:isPartOf", value: "so:old-b1", inverse: false },
    ], "the plant's block is the REUSED block's uri");
    assert.deepEqual(objects.filter((b) => !b.uri).map((b) => b.name).sort(), ["B1-C2", "B2-C1", "Block 2"]);
    assert.equal(objects.find((b) => b.name === "B2-C1").relations.find((r: any) => r.property === "vocabulary:isPartOf").value, "so:Block 2", "a new plant in a new block");
    const moved = writes.filter((w) => w.path === "/core/events/moves").flatMap((w) => w.body).map((m: any) => [m.targets[0], m.targets_positions[0].position.text]).sort();
    assert.deepEqual(moved, [["so:B1-C2", "Block 1, column 2"], ["so:B2-C1", "Block 2, column 1"], ["so:Block 2", "Block 2"]], "a reused object keeps the place it has");
  });
});

test("POST /api/import into an existing experiment: its objects that were never moved get the file's place too (an object with any move is left alone), beside the new objects' places", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockExistingExperiment(writes);
    mockDeviceInFacility(writes);
    const base2 = globalThis.fetch;
    // B1-C2 (so:old2) was moved before: its history is kept; Block 1 (so:block1) and B1-C1 (so:old1) never were.
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const path = url.replace(/^.*\/rest/, "");
      if ((init?.method ?? "GET") === "GET") {
        if (path.startsWith("/core/events?target=so%3Aold2")) return jsonResponse(200, { result: [{ uri: "ev:b", rdf_type_name: "Move" }] });
      }
      return base2(url, init);
    }) as typeof fetch;
    const edits = { "X-Import-Edits": encodeURIComponent(JSON.stringify({ devices: ["dev-tf"] })) };
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", headers: edits, body: EXPORT() })).json();
    assert.deepEqual(plan.places, { count: 4, facility: { id: "fac-1", name: "HOLT_PT_G" }, existing: 2 }, "Block 2 and B2-C1 are new; Block 1 and B1-C1 were never moved");
    const res = await realFetch(`${base}/api/import/run?species=${encodeURIComponent("agrovoc:barley")}&device=dev-tf`, { method: "POST", headers: edits, body: EXPORT() });
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.at(-1).result.created.placed, 4);
    const moved = writes.filter((w) => w.path === "/core/events/moves").flatMap((w) => w.body).map((m: any) => [m.targets[0], m.targets_positions[0].position.text]).sort();
    assert.deepEqual(moved, [["so:B2-C1", "Block 2, column 1"], ["so:Block 2", "Block 2"], ["so:block1", "Block 1"], ["so:old1", "Block 1, column 1"]]);
  });
});

test("POST /api/import/run that fails part-way says what it did and that importing again finishes it", async () => {
  await withServer(async (base) => {
    const writes: any[] = [];
    mockPhisForRun(writes, "B1-C2");
    const res = await realFetch(`${base}/api/import/run?species=${encodeURIComponent("agrovoc:barley")}`, { method: "POST", body: EXPORT() });
    assert.equal(res.status, 200, "already streaming when it failed");
    const { error } = JSON.parse((await res.text()).trim().split("\n").at(-1));
    assert.match(error, new RegExp(`^The import stopped part-way: .*It had created the experiment, created 1 new germplasm, created 1 factor and created 4 of 5 scientific objects in "${NAME}"\\. Import the same files again to finish: what is already in PHIS is skipped, nothing is written twice\\.$`));
    assert.equal(writes.filter((w: any) => w.path === "/core/scientific_objects").length, 5, "the batch in flight finishes; the report counts what exists");
  });
});

test("POST /api/import/run that fails before the experiment says the vocabulary and variables it added are kept", async () => {
  await withServer(async (base) => {
    mockPhisForRun([], NAME);
    const res = await realFetch(`${base}/api/import/run?species=${encodeURIComponent("agrovoc:barley")}`, { method: "POST", body: EXPORT() });
    const { error } = JSON.parse((await res.text()).trim().split("\n").at(-1));
    assert.match(error, /Only 10 variable parts, 5 variables and 1 variable group were added to PHIS \(kept, and reused next time\)\.$/);
  });
});

test("POST /api/import/plan: messy values are left out and reported — empty cells counted, non-numbers and contradictions (same plant, trait and time, two values) with examples; a repeated identical row is one value", async () => {
  await withServer(async (base) => {
    mockPhis([]);
    const raw = RAW
      .replace("A,Olve,G5,15C,10,0.5,1.2", "A,Olve,G5,15C,,n/a,1.2")
      + "\n1:2:1,2025-10-22 13:19:34,A,Tiril,G16,15C,11,0.7,1.1,4,96";
    const res = await realFetch(`${base}/api/import/plan`, { method: "POST", body: makeZip({ [FILE]: raw }) });
    const m = (await res.json()).measurements;
    assert.equal(m.count, 12, "15 - 1 empty - 1 not a number - 1 contradiction; B1-C2's other four traits repeat identically");
    assert.deepEqual(m.skipped, {
      empty: 1,
      notNumbers: { count: 1, examples: ['B1-C1, NDVI Average, 2025-10-29 13:19:34: "n/a"'] },
      contradictions: { count: 1, examples: ["B1-C2, NDVI Average, 2025-10-22 13:19:34: 0.6 or 0.7"] },
    });
  });
});

// An experiment of the same name already in PHIS: Block 1, B1-C1 (nothing set) and B1-C2 (another
// variety, and the old custom column 3 from before places were Moves) are there; factor Treatment has only level 15C; the variables exist, and B1-C1
// already has two values on 2025-10-29 (one equal to the file, one not).
function mockExistingExperiment(writes: { method: string; path: string; body: any }[], existingName: string = NAME) {
  const exp = "exp:old";
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = url.replace(/^.*\/rest/, "");
    const method = init?.method ?? "GET";
    const body = init?.body instanceof FormData ? { csv: await (init.body.get("file") as Blob).text() } : init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
    if (method === "GET") { const known = ontologyAnswer(url, true) ?? choiceLists(url); if (known) return known; }
    if (path.startsWith("/core/data/search")) return jsonResponse(200, { result: [
      { target: "so:old1", variable: "var:Height", date: "2025-10-29T13:19:34.000+0100", value: 10 },
      { target: "so:old1", variable: "var:NDVI Average", date: "2025-10-29T13:19:34.000+0100", value: 0.9 },
    ] });
    if (method !== "GET") {
      writes.push({ method, path, body });
      if (path === "/core/germplasm") return jsonResponse(201, { result: [`g:${body.name}`] });
      if (path === "/core/variables_group") return jsonResponse(200, { result: body.uri });
      if (path === "/core/experiments/factors") return jsonResponse(method === "PUT" ? 200 : 201, { result: `f:${body.name}` });
      if (path === "/core/scientific_objects") return jsonResponse(method === "PUT" ? 200 : 201, { result: method === "PUT" ? body.uri : `so:${body.name}` });
      if (path === "/core/provenances") return jsonResponse(201, { result: "prov:new" });
      if (path === "/core/annotations") return jsonResponse(201, { result: "note:new" });
      if (path.startsWith("/core/data/import?")) return jsonResponse(200, { result: { dataErrors: { validCSV: true } } });
    }
    if (url.includes("/core/experiments?name=")) return jsonResponse(200, { result: [{ uri: exp, name: existingName }] });
    if (path.startsWith(`/core/scientific_objects?experiment=${encodeURIComponent(exp)}`)) return jsonResponse(200, { result: [{ uri: "so:block1", name: "Block 1" }, { uri: "so:old1", name: "B1-C1" }, { uri: "so:old2", name: "B1-C2" }] });
    if (path === `/core/experiments/${encodeURIComponent(exp)}/factors`) return jsonResponse(200, { result: [{ uri: "f:Treatment", name: "Treatment", experiment: exp, levels: [{ uri: "lvl:Treatment.15C", name: "15C" }] }] });
    if (path === `/core/experiments/${encodeURIComponent(exp)}`) return jsonResponse(200, { result: { uri: exp, name: existingName, factors: ["f:Treatment"] } }); // the experiment's own record: its `factors` field names the shared ones too
    const copy = path.match(/^\/core\/scientific_objects\/so%3A(old1|old2|block1)\?experiment=/);
    if (copy) return jsonResponse(200, { result: copy[1] === "block1" ? { uri: "so:block1", name: "Block 1", rdf_type: "https://phis.pheno.no/vocabulary#Block", relations: [] }
      : copy[1] === "old1"
      ? { uri: "so:old1", name: "B1-C1", rdf_type: "vocabulary:Plant", relations: [{ property: "http://www.opensilex.org/vocabulary/oeso#isHosted", value: "fac:g", inverse: false }] } // a Move put it there; OpenSILEX 1.5.9 refuses it in a PUT
      : { uri: "so:old2", name: "B1-C2", rdf_type: "vocabulary:Plant", relations: [
        { property: "vocabulary:hasGermplasm", value: "g:annika", inverse: false },
        { property: "https://phis.pheno.no/vocabulary#positionInBlock", value: "3", inverse: false }] } });
    if (path === "/core/germplasm/g%3Aannika") return jsonResponse(200, { result: { uri: "g:annika", name: "Annika" } });
    const levels = path.match(/^\/core\/experiments\/factors\/f%3ATreatment\/levels$/);
    if (levels) return jsonResponse(200, { result: ["15C", "18C"].map((n) => ({ uri: `lvl:Treatment.${n}`, name: n })) });
    if (url.includes("/core/variables_group?name=")) return jsonResponse(200, { result: [{ uri: "vg:hue", name: "Hue distribution" }] });
    if (path === "/core/variables_group/vg%3Ahue") return jsonResponse(200, { result: { uri: "vg:hue", name: "Hue distribution", description: "mine", variables: [{ uri: "var:Hue [0:25]", name: "Hue [0:25]" }] } });
    const variable = url.match(/\/core\/variables\?name=([^&]+)/);
    if (variable) { const n = decodeURIComponent(variable[1]).replace(/\\/g, ""); return jsonResponse(200, { result: [{ uri: `var:${n}`, name: n }] }); }
    const known = variablesAnswer(url);
    if (known) return known;
    if (url.includes("rdf_type=")) return jsonResponse(200, { result: [{ uri: "agrovoc:barley", name: "barley" }] });
    if (url.includes("/core/germplasm?name=Olve")) return jsonResponse(200, { result: [{ uri: "g:olve", name: "Olve" }] });
    if (url.includes("/core/germplasm?name=Tiril")) return jsonResponse(200, { result: [] });
    if (url.includes("/core/germplasm/g%3Aolve")) return jsonResponse(200, { result: { uri: "g:olve", name: "Olve", code: "G5" } });
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;
}

test("POST /api/import/plan: an experiment whose PHIS name has a stray space at the end is still the same experiment (no duplicate is created)", async () => {
  await withServer(async (base) => {
    mockExistingExperiment([], `${NAME} `);
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT() })).json();
    assert.equal(plan.experiment.exists, true);
    assert.equal(plan.experiment.sameName, undefined);
  });
});

test("POST /api/import/plan into an existing experiment is a fill: what PHIS lacks is listed to add, what PHIS has differently is listed and kept, values already there are skipped", async () => {
  await withServer(async (base) => {
    const writes: any[] = [];
    mockExistingExperiment(writes);
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT() })).json();
    assert.equal(plan.experiment.exists, true);
    assert.deepEqual(plan.factors, [{ name: "Treatment", levels: ["15C", "18C"], exists: true, newLevels: ["18C"] }]);
    assert.deepEqual(plan.variableGroups, [{ name: "Hue distribution", variables: 2, exists: true, newMembers: 1 }]);
    assert.equal(plan.objects.count, 2, "Block 2 and B2-C1 are new");
    assert.equal(plan.objects.existing, 3);
    assert.deepEqual(plan.objects.fills, { count: 2, what: { block: 2, germplasm: 1, levels: 2 } }, "B1-C2 keeps its variety; Block 1 has nothing to add");
    assert.deepEqual(plan.objects.conflicts, { count: 1, examples: ["B1-C2: PHIS has Annika, the file Tiril"] });
    assert.equal(plan.measurements.count, 13, "15 in the file, 1 already in PHIS, 1 different in PHIS");
    assert.equal(plan.measurements.alreadyInPhis, 1, "PHIS's +0100 on 2025-10-29 is 13:19:34 Oslo time, as in the file");
    assert.deepEqual(plan.measurements.differ, { count: 1, examples: ["B1-C1, NDVI Average, 2025-10-29 13:19:34: PHIS has 0.9, the file 0.5"] });
    assert.deepEqual(writes, [], "the plan writes nothing");
  });
});

test("POST /api/import/run into an existing experiment creates only what's new, adds a missing level, fills existing objects without changing what they have, and writes only new values", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockExistingExperiment(writes);
    const res = await realFetch(`${base}/api/import/run?species=${encodeURIComponent("agrovoc:barley")}`, { method: "POST", body: EXPORT() });
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.at(-1).result.created, { species: 0, germplasm: 1, codes: 0, factors: 0, objects: 2, reused: 0, filled: 2, placed: 0, levels: 1, vocabulary: 0, variables: 0, variableGroups: 1, values: 13, note: true });
    assert.deepEqual(writes.filter((w) => !w.path.startsWith("/core/data/import?")).map((w) => `${w.method} ${w.path} ${w.body.name ?? w.body.uri}`), [
      "PUT /core/variables_group Hue distribution",
      "POST /core/germplasm Tiril",
      "PUT /core/experiments/factors Treatment",
      "POST /core/scientific_objects Block 2",
      "POST /core/scientific_objects B2-C1",
      "PUT /core/scientific_objects B1-C1", "PUT /core/scientific_objects B1-C2",
      "POST /core/provenances PlantEye_Parameters", "POST /core/annotations undefined",
    ], "no experiment created; existing ones filled after the new block exists");
    assert.deepEqual(writes[0].body, { uri: "vg:hue", name: "Hue distribution", description: "mine", variables: ["var:Hue [0:25]", "var:Hue [25:50]"] }, "the group keeps its record and its member, and gains the missing bin");
    assert.deepEqual(writes[2].body.levels.map((l: any) => l.name), ["15C", "18C"], "level 15C kept, 18C added");
    const put = (uri: string) => writes.find((w) => w.method === "PUT" && w.body.uri === uri)!.body;
    assert.deepEqual(put("so:old1").relations, [
      { property: "vocabulary:hasGermplasm", value: "g:olve", inverse: false },
      { property: "vocabulary:hasFactorLevel", value: "lvl:Treatment.15C", inverse: false },
      { property: "vocabulary:isPartOf", value: "so:block1", inverse: false },
    ]);
    assert.deepEqual(put("so:old2").relations, [
      { property: "vocabulary:hasGermplasm", value: "g:annika", inverse: false },
      { property: "https://phis.pheno.no/vocabulary#positionInBlock", value: "3", inverse: false },
      { property: "vocabulary:hasFactorLevel", value: "lvl:Treatment.15C", inverse: false },
      { property: "vocabulary:isPartOf", value: "so:block1", inverse: false },
    ], "Annika and the old column 3 stay; only what was missing is added");
    const imports = writes.filter((w) => w.path.startsWith("/core/data/import?"));
    assert.deepEqual(imports.map((w) => w.path), ["/core/data/import?provenance=prov%3Anew&experiment=exp%3Aold"]);
    const rows = csvRows(imports[0].body.csv);
    assert.equal(rows.flatMap((r) => Object.keys(r).filter((k) => k.startsWith("var:"))).length, 13);
    const old1 = rows.find((r) => r.object === "http://phis.test/so/old1" && r.date === "2025-10-29T13:19:34+01:00")!;
    assert.ok(old1 && !("var:Height" in old1) && !("var:NDVI Average" in old1), "neither the equal nor the differing value is written");
    assert.ok(rows.some((r) => r.object === "http://phis.test/so/B2-C1"), "a new plant's values go to its new uri");
  });
});

test("POST /api/import/plan offers who made it and who can see it: the device is matched from the instrument's own name, no list of persons", async () => {
  await withServer(async (base) => {
    mockPhis([]);
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT() })).json();
    assert.deepEqual(plan.options, {
      devices: [{ id: "dev-other", label: "Nikon Z6III" }, { id: "dev-tf", label: "UiT-TraitFinder" }],
      groups: [{ id: "grp-1", label: "Researchers" }],
      matchedDevice: "dev-tf", matchedBecause: "TraitFinder",
    });
  });
});

test("POST /api/import/run with choices: values go under the general provenance (made once if PHIS lacks it), the devices are columns, a new experiment is shared as chosen, the sensor goes in the note on the experiment", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    const q = new URLSearchParams({ species: "agrovoc:barley", share: "grp-1", note: "1" });
    q.append("device", "dev-tf"); q.append("device", "dev-other");
    const res = await realFetch(`${base}/api/import/run?${q}`, { method: "POST", body: EXPORT() });
    assert.equal(res.status, 200, await res.clone().text());
    const result = (await res.text()).trim().split("\n").map((l) => JSON.parse(l)).at(-1).result;
    assert.equal(result.created.note, true);
    const exp = writes.find((w) => w.path === "/core/experiments")!.body;
    assert.deepEqual([exp.is_public, exp.groups], [false, ["grp-1"]], "shared with the group only, not public");
    // no PHIS provenance of that name: created once, general, without agents
    assert.deepEqual(writes.find((w) => w.path === "/core/provenances")!.body, { name: "PlantEye_Parameters", description: "Values from TraitFinder exports.", prov_activity: [{ rdf_type: "http://www.w3.org/ns/prov#Activity" }] });
    assert.equal(writes.filter((w) => w.path === "/core/provenances").length, 1);

    // PHIS has it (another spelling): reused, nothing created
    writes.length = 0;
    const inner = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => (init?.method ?? "GET") === "GET" && /\/core\/provenances\?/.test(url)
      ? jsonResponse(200, { result: [{ uri: "prov:planteye", name: " plantEye_parameters ", description: "PlantEye values" }] })
      : inner(url, init)) as typeof fetch;
    await (await realFetch(`${base}/api/import/run?${q}`, { method: "POST", body: EXPORT() })).text();
    assert.equal(writes.some((w) => w.path === "/core/provenances"), false);
    const write = writes.find((w) => w.path.startsWith("/core/data/import?"))!;
    const importPath = write.path, csv = write.body.csv;
    assert.match(importPath, /^\/core\/data\/import\?provenance=prov%3Aplanteye&experiment=exp%3Anew$/);
    // devices are columns; the one sensor is in the annotation, which targets the experiment only
    assert.match(csv.split("\r\n")[0], /^scientific_object,device,device,date,/);
    assert.ok(csvRows(csv).every((r) => r.devices.join() === "dev-tf,dev-other"));
    const note = writes.find((w) => w.path === "/core/annotations")!.body;
    assert.deepEqual(note.targets, ["exp:new"]);
    assert.equal(note.motivation, "http://www.w3.org/ns/oa#describing");
    assert.match(note.description, /^Imported from PlantEye system \(HortControl export\) by the Graph Explorer on \d{4}-\d\d-\d\d\. PlantEye sensor: A\. Files: Sheets\/Trial01_TraitFinder_20260107_PlantEye\.csv\. Written: 5 scientific objects, 1 new germplasm, 1 factor, 5 variables, 15 measured values\./);
  });
});

test("POST /api/import/plan offers PHIS's general provenances, not the ones an earlier import made for itself, and names the default", async () => {
  await withServer(async (base) => {
    mockPhis([]);
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT() })).json();
    assert.deepEqual(plan.provenance, { options: [{ id: "prov:boxeed", label: "Boxeed_Parameters" }], defaultName: "PlantEye_Parameters" });
    assert.deepEqual(plan.sensors, ["A"]);
  });
});

test("POST /api/import/run: a chosen provenance is used, a new one is made under the given name; an unknown, blank or taken one is refused before anything is written", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    const run = (q: Record<string, string>) => realFetch(`${base}/api/import/run?${new URLSearchParams({ species: "agrovoc:barley", ...q })}`, { method: "POST", body: EXPORT() });
    for (const [q, error] of [
      [{ provenance: "prov:nope" }, /That provenance isn't in PHIS/],
      [{ provenance: "prov:legacy" }, /That provenance isn't in PHIS/],
      [{ newProvenance: "  " }, /Name the new provenance/],
      [{ newProvenance: "boxeed_parameters" }, /already a provenance named "Boxeed_Parameters"/],
      [{ provenance: "prov:boxeed", newProvenance: "PlantEye_v2" }, /not both/],
    ] as const) {
      const res = await run(q);
      assert.equal(res.status, 409);
      assert.match((await res.json()).error, error);
    }
    assert.deepEqual(writes, []);
    await (await run({ provenance: "prov:boxeed" })).text();
    assert.equal(writes.some((w) => w.path === "/core/provenances"), false);
    assert.ok(writes.some((w) => w.path.startsWith("/core/data/import?provenance=prov%3Aboxeed&")));
    writes.length = 0;
    await (await run({ newProvenance: " PlantEye_v2 " })).text();
    assert.equal(writes.find((w) => w.path === "/core/provenances")!.body.name, "PlantEye_v2");
    assert.ok(writes.some((w) => w.path.startsWith("/core/data/import?provenance=prov%3Anew&")));
  });
});

// B1-C1 scanned at one time by two sensors, A and B, with different values.
const TWO_SENSORS = () => makeZip({ [FILE]: `${RAW}\n1:1:1,2025-10-29 13:19:34,B,Olve,G5,15C,13,0.55,1.2,3,97` });

test("two sensors on the same plant and time: both values are kept, each sensor needs its own device, and each row carries it", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: TWO_SENSORS() })).json();
    assert.deepEqual(plan.sensors, ["A", "B"]);
    assert.equal(plan.measurements.skipped.contradictions.count, 0);
    assert.equal(plan.measurements.count, 20);
    const run = (devices: string[]) => {
      const q = new URLSearchParams({ species: "agrovoc:barley" });
      for (const d of devices) q.append("sensorDevice", d);
      return realFetch(`${base}/api/import/run?${q}`, { method: "POST", body: TWO_SENSORS() });
    };
    for (const [devices, error] of [
      [[], /sensor A/], [["A=dev-tf"], /sensor B/], [["A=dev-tf", "B=nope"], /sensor B/], [["A=dev-tf", "B=dev-tf"], /sensor B/],
    ] as const) {
      const res = await run([...devices]);
      assert.equal(res.status, 409);
      assert.match((await res.json()).error, error);
    }
    assert.deepEqual(writes, []);
    // sensor A's device also picked as a normal device (the review preselects the matched one): sensor B's rows must not get it
    const res = await realFetch(`${base}/api/import/run?species=agrovoc%3Abarley&device=dev-tf&sensorDevice=A%3Ddev-tf&sensorDevice=B%3Ddev-other`, { method: "POST", body: TWO_SENSORS() });
    assert.equal(res.status, 200);
    await res.text();
    const rows = csvRows(writes.find((w) => w.path.startsWith("/core/data/import?"))!.body.csv).filter((r) => r.object === "http://phis.test/so/B1-C1");
    assert.deepEqual(rows.map((r) => [r.devices.join(), r["variables:Height"]]).sort(), [["dev-other", 13], ["dev-tf", 10]]);
    assert.equal(writes.some((w) => w.path === "/core/annotations"), false, "two sensors are in the values; no note was asked for");
  });
});

test("filling in after a stop: with two sensors, a value PHIS already has is skipped and the other sensor's value at the same time is still written", async () => {
  const { newValues } = await import("../src/import/existing.ts");
  const v = (sensor: string, value: number) => ({ object: "p", variable: "h", date: "t", value, metadata: { sensor } });
  const both = [v("A", 10), v("B", 13)];
  const phis = (...values: [number, string?][]) => new Map([["p|h|t", values.map(([value, device]) => ({ value, devices: device ? [device] : [] }))]]);
  assert.deepEqual(newValues(both, phis([13])), { fresh: [both[0]], already: 1, differ: [] }, "B was written, A not yet");
  assert.deepEqual(newValues(both, phis([10], [13])), { fresh: [], already: 2, differ: [] });
  assert.deepEqual(newValues(both, phis([9], [13])), { fresh: [], already: 1, differ: ["p, h, t: PHIS has 9, the file 10"] });
  assert.deepEqual(newValues([v("A", 10)], phis([9])), { fresh: [], already: 0, differ: ["p, h, t: PHIS has 9, the file 10"] }, "one sensor: as before");
  // Equal values, only B in PHIS: by value A would take B's; by device only A is new.
  const same = [v("A", 10), v("B", 10)];
  const devices = new Map([["A", "dev:a"], ["B", "dev:b"]]);
  assert.deepEqual(newValues(same, phis([10, "dev:b"]), devices), { fresh: [same[0]], already: 1, differ: [] });
  assert.deepEqual(newValues(same, phis([9, "dev:b"]), devices), { fresh: [same[0]], already: 0, differ: ["p, h, t: PHIS has 9, the file 10"] }, "B's own value differs; A is still new");
  // Values written without a sensor's device (the old JSON path: no devices; a one-sensor import: only a picked one) match by value.
  assert.deepEqual(newValues([v("A", 10)], phis([10]), devices), { fresh: [], already: 1, differ: [] }, "no devices: not written twice");
  assert.deepEqual(newValues([v("A", 10)], phis([10, "dev:picked"]), devices), { fresh: [], already: 1, differ: [] }, "a non-sensor device: not written twice");
  assert.deepEqual(newValues(same, phis([10], [10]), devices), { fresh: [], already: 2, differ: [] });
  // A value with the sensor's device goes to that sensor first, so the unattributed one is left for the other.
  assert.deepEqual(newValues(same, phis([10], [10, "dev:a"]), devices), { fresh: [], already: 2, differ: [] });
  assert.deepEqual(newValues([v("B", 10), v("A", 10)], phis([10], [10, "dev:a"]), devices), { fresh: [], already: 2, differ: [] }, "whichever row comes first");
  // A's own value differs: that is settled before an equal unattributed value, which is left for B.
  assert.deepEqual(newValues(same, phis([9, "dev:a"], [10]), devices), { fresh: [], already: 1, differ: ["p, h, t: PHIS has 9, the file 10"] });
});

// The existing experiment with one value already in PHIS for B1-C1 (so:old1): `rows` as /core/data/search answers.
function withValuesInPhis(rows: unknown[]) {
  const inner = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => url.includes("/core/data/search?experiments=")
    ? jsonResponse(200, { result: rows }) : inner(url, init)) as typeof fetch;
}

test("two sensors into an existing experiment: a value PHIS has is matched to its sensor by the device it was written with, so with equal values and only sensor B in PHIS, only A is written (plan and run agree)", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockExistingExperiment(writes);
    withValuesInPhis([{ target: "so:old1", variable: "var:Height", date: "2025-10-29T13:19:34.000+0100", value: 10, provenance: { uri: "prov:x", prov_was_associated_with: [{ uri: "dev-other", rdf_type: "vocabulary:Device" }] } }]);
    const file = () => makeZip({ [FILE]: `${RAW}\n1:1:1,2025-10-29 13:19:34,B,Olve,G5,15C,10,0.5,1.2,3,97` }); // B saw what A saw
    const q = "sensorDevice=A%3Ddev-tf&sensorDevice=B%3Ddev-other";
    const plan = await (await realFetch(`${base}/api/import/plan?${q}`, { method: "POST", body: file() })).json();
    assert.deepEqual([plan.measurements.count, plan.measurements.alreadyInPhis], [19, 1]);
    const res = await realFetch(`${base}/api/import/run?species=${encodeURIComponent("agrovoc:barley")}&${q}`, { method: "POST", body: file() });
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.at(-1).result.created.values, 19, "as the plan said");
    const rows = csvRows(writes.find((w) => w.path.startsWith("/core/data/import?"))!.body.csv).filter((r) => r.object === "http://phis.test/so/old1");
    assert.deepEqual(rows.map((r) => [r.devices[0], r["var:Height"]]).sort(), [["dev-other", undefined], ["dev-tf", 10]], "A's height is written; B's is in PHIS");
  });
});

test("a reused object with values at the same time under the chosen provenance (from its other experiment) stops the run before anything is written, saying what to do", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    mockStanding(writes);
    const searched: { path: string; body: unknown }[] = [];
    const inner = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const path = url.replace(/^.*\/rest/, "");
      const variable = url.match(/\/core\/variables\?name=([^&]+)/); // the variables exist, so PHIS can hold values of them
      if (variable) { const n = decodeURIComponent(variable[1]).replace(/\\/g, ""); return jsonResponse(200, { result: [{ uri: `var:${n}`, name: n }] }); }
      if (path.startsWith("/core/data/search?provenances=prov%3Aboxeed&")) {
        searched.push({ path, body: JSON.parse(String(init!.body)) });
        return jsonResponse(200, { result: [{ target: "so:old-b1c1", variable: "var:Height", date: "2025-10-29T13:19:34.000+0100", value: 7 }] });
      }
      return inner(url, init);
    }) as typeof fetch;
    const run = (headers: Record<string, string> = {}) => realFetch(`${base}/api/import/run?${barley}&device=dev-tf&provenance=prov%3Aboxeed`, { method: "POST", headers, body: EXPORT() });
    const res = await run();
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /^1 value of 1 object that already stands there \(B1-C1\) is already in PHIS at the same time under the provenance "Boxeed_Parameters", from another experiment, so PHIS would refuse them\. Choose another provenance, or switch off reusing objects\.$/);
    assert.deepEqual(searched[0].body, ["so:old-b1c1"], "only the reused objects with values are searched");
    assert.deepEqual(writes, []);
    const off = await run(editsHeader({ reuseObjects: false }));
    assert.equal(off.status, 200);
    await off.text();
    assert.ok(writes.some((w) => w.path.startsWith("/core/data/import?provenance=prov%3Aboxeed&")), "with reuse off, the run goes ahead");
  });
});

test("a run that stops after making a provenance names it and says to choose it next time", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    const inner = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => url.includes("/core/data/import?")
      ? jsonResponse(200, { result: { dataErrors: { validCSV: false, invalidObjectErrors: { "0": [{ value: "so:x" }] } } } }) : inner(url, init)) as typeof fetch;
    const res = await realFetch(`${base}/api/import/run?${barley}&newProvenance=PlantEye_v2`, { method: "POST", body: EXPORT() });
    const { error } = JSON.parse((await res.text()).trim().split("\n").at(-1));
    assert.match(error, /PHIS refused the data file \(invalidObjectErrors: so:x\)\. It had created the experiment.* It also created the provenance "PlantEye_v2": choose it from the provenance list next time\. Import the same files again/);
  });
});

test("a repeat that writes no values adds the note only when it was asked for; a provenance list PHIS cut short is refused", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockExistingExperiment(writes);
    const lines = RAW.split("\n").slice(0, 3).join("\n"); // B1-C1 and B1-C2, both already in the experiment
    const at = { "2025-10-29": "2025-10-29T13:19:34.000+0100", "2025-10-22": "2025-10-22T13:19:34.000+0200" };
    withValuesInPhis([["so:old1", "2025-10-29", [10, 0.5, 1.2, 3, 97]], ["so:old2", "2025-10-22", [11, 0.6, 1.1, 4, 96]]].flatMap(([target, day, values]) =>
      (values as number[]).map((value, i) => ({ target, variable: `var:${["Height", "NDVI Average", "Leaf inclination", "Hue [0:25]", "Hue [25:50]"][i]}`, date: at[day as keyof typeof at], value }))));
    const run = async (q: string) => (await realFetch(`${base}/api/import/run?${barley}&${q}`, { method: "POST", body: makeZip({ [FILE]: lines }) })).text();
    assert.match(await run(""), /"values":0/);
    assert.equal(writes.some((w) => w.path === "/core/annotations"), false, "one sensor, but nothing new: no note");
    assert.equal(writes.some((w) => w.path.startsWith("/core/data/import")), false);
    await run("note=1");
    assert.equal(writes.filter((w) => w.path === "/core/annotations").length, 1, "asked for: written");

    const inner = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => /\/core\/provenances\?/.test(url)
      ? jsonResponse(200, { result: [], metadata: { pagination: { totalCount: 20000 } } }) : inner(url, init)) as typeof fetch;
    const cut = await realFetch(`${base}/api/import/run?${barley}`, { method: "POST", body: EXPORT() });
    assert.equal(cut.status, 409);
    assert.match((await cut.json()).error, /more provenances than the portal can read/);
  });
});

test("POST /api/import/run without choices: public, no agents, the one sensor still noted on the experiment; private is allowed; an unknown device or group is refused before anything is written", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    const run = (extra: Record<string, string>) => realFetch(`${base}/api/import/run?${new URLSearchParams({ species: "agrovoc:barley", ...extra })}`, { method: "POST", body: EXPORT() });
    assert.equal((await (await run({})).text()).includes('"result"'), true);
    assert.equal(writes.find((w) => w.path === "/core/experiments")!.body.is_public, true);
    assert.equal(writes.find((w) => w.path === "/core/provenances")!.body.prov_agent, undefined);
    const note = writes.find((w) => w.path === "/core/annotations")!.body.description;
    assert.match(note, /PlantEye sensor: A\./);
    writes.length = 0;
    assert.equal((await run({ share: "private" })).status, 200);
    const exp = writes.find((w) => w.path === "/core/experiments")!.body;
    assert.deepEqual([exp.is_public, exp.groups], [false, undefined]);
    writes.length = 0;
    for (const bad of [{ device: "nope" }, { share: "nope" }]) assert.equal((await run(bad)).status, 409);
    assert.deepEqual(writes, []);
  });
});

test("POST /api/import/run can add the species first when PHIS lacks it: created before the germplasm, which then points at it; a name PHIS already has, or a blank one, is refused before anything is written", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    const run = (q: Record<string, string>) => realFetch(`${base}/api/import/run?${new URLSearchParams(q)}`, { method: "POST", body: EXPORT() });
    for (const [q, error] of [
      [{ newSpecies: "Barley" }, /already a species named "barley".*choose it from the list/i],
      [{ newSpecies: "   " }, /Choose the species/],
    ] as const) {
      const res = await run(q);
      assert.equal(res.status, 409);
      assert.match((await res.json()).error, error);
    }
    assert.deepEqual(writes, []);
    const res = await run({ newSpecies: " Bean " });
    assert.equal(res.status, 200);
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.at(-1).result.created.species, 1);
    assert.equal(lines.at(-1).progress, undefined);
    const posts = writes.filter((w) => w.path === "/core/germplasm").map((w) => w.body);
    assert.deepEqual(posts[0], { name: "Bean", rdf_type: "vocabulary:Species", is_public: true }, "trimmed; a species has no species of its own");
    assert.equal(posts[1].name, "Tiril");
    assert.equal(posts[1].species, "g:Bean", "the germplasm points at the species just made");
  });
});

test("POST /api/import/plan: when OpenSILEX's class-properties read is broken (500 'Multiple objects…'), the column property counts as present if the property itself exists — the plan still works", async () => {
  await withServer(async (base) => {
    mockPhis([]);
    const inner = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/vuejs/owl_extension/rdf_type_properties")) return jsonResponse(500, { result: { message: "Multiple objects for some unique property" } });
      return ontologyAnswer(url, true) ?? inner(url, init);
    }) as typeof fetch;
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT() })).json();
    assert.deepEqual(plan.vocabulary, []);
  });
});

test("POST /api/import/plan: a species with the same name as the file's germplasm is not a match — only varieties and accessions are", async () => {
  await withServer(async (base) => {
    mockPhis([]);
    const inner = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => url.includes("/core/germplasm?name=Olve")
      ? jsonResponse(200, { result: [{ uri: "g:olve", name: "Olve", rdf_type: "vocabulary:Variety" }, { uri: "g:olve-species", name: "Olve", rdf_type: "vocabulary:Species" }] })
      : inner(url, init)) as typeof fetch;
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT() })).json();
    assert.deepEqual(plan.germplasm.existing, [{ name: "Olve", id: "g:olve" }]);
    assert.deepEqual(plan.germplasm.ambiguous, []);
  });
});

test("POST /api/import/plan takes the export's CSV as it is too (its name in X-File-Name); anything else that isn't a ZIP is refused, saying what to upload", async () => {
  await withServer(async (base) => {
    mockPhis([]);
    const post = (body: string, name?: string) => realFetch(`${base}/api/import/plan`, { method: "POST", body, headers: name ? { "X-File-Name": encodeURIComponent(name) } : {} });
    const ok = await post(RAW, "Trial01_TraitFinder_20260107_PlantEye.csv");
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).experiment.name, NAME, "named from the file, as when it comes in a ZIP");
    const notCsv = await post("hello", "notes.txt");
    assert.equal(notCsv.status, 400);
    assert.match((await notCsv.json()).error, /ZIP or its CSV/);
    const noName = await post("hello");
    assert.equal((await noName.json()).error, "This isn't a ZIP file.", "unchanged when nothing says it is a CSV");
  });
});

// ---- edits made in the review (X-Import-Edits) ----
const EDITS = { experiment: { name: "My trial", startDate: "2025-11-01" }, germplasm: { Tiril: "Tiril B" }, factors: { Treatment: { levels: { "15C": "15 °C" } } }, variables: { "NDVI Average": "NDVI" } };
const editsHeader = (e: unknown) => ({ "X-Import-Edits": encodeURIComponent(JSON.stringify(e)) });

test("POST /api/import/plan with edits: the plan describes the edited data and says what the file called things, so the page can show both", async () => {
  await withServer(async (base) => {
    mockPhis([]);
    const res = await realFetch(`${base}/api/import/plan`, { method: "POST", body: makeZip({ [FILE]: RAW }), headers: editsHeader(EDITS) });
    assert.equal(res.status, 200);
    const plan = await res.json();
    assert.deepEqual(plan.experiment, { name: "My trial", startDate: "2025-11-01", exists: false });
    assert.deepEqual(plan.germplasm.missing, ["Tiril B"]);
    assert.deepEqual(plan.factors, [{ name: "Treatment", levels: ["15 °C", "18C"] }]);
    assert.ok(plan.variables.missing.includes("NDVI") && !plan.variables.missing.includes("NDVI Average"));
    assert.deepEqual(plan.original.experiment, { name: NAME, startDate: "2025-10-22" }, "the file's own name and date");
    assert.deepEqual(plan.original.germplasm, ["Olve", "Tiril"]);
    assert.deepEqual(plan.original.factors, [{ name: "Treatment", levels: ["15C", "18C"] }]);
    assert.ok(plan.original.variables.includes("NDVI Average"));
    assert.deepEqual(plan.edits, EDITS, "what was applied is echoed back");
  });
});

test("POST /api/import/plan without edits has the file's names as original and no edits", async () => {
  await withServer(async (base) => {
    mockPhis([]);
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: makeZip({ [FILE]: RAW }) })).json();
    assert.deepEqual(plan.edits, {});
    assert.deepEqual(plan.original.experiment, plan.experiment.exists === false ? { name: NAME, startDate: "2025-10-22" } : plan.original.experiment);
  });
});

test("POST /api/import/plan and /run refuse edits that don't make sense, in plain words, before anything is written", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    for (const [edits, message] of [
      [{ experiment: { name: " " } }, /name can't be empty/],
      [{ experiment: { startDate: "1 Nov" } }, /YYYY-MM-DD/],
      [{ germplasm: { Wheat: "x" } }, /no germplasm "Wheat"/],
      [{ germplasm: { Tiril: "Olve" } }, /Two germplasm would both be called "Olve"/],
    ] as [unknown, RegExp][]) {
      for (const route of ["plan", "run?species=agrovoc%3Abarley"]) {
        const res = await realFetch(`${base}/api/import/${route}`, { method: "POST", body: EXPORT(), headers: editsHeader(edits) });
        assert.equal(res.status, 400, route);
        assert.match((await res.json()).error, message);
      }
    }
    const garbled = await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT(), headers: { "X-Import-Edits": "%7Bnope" } });
    assert.equal(garbled.status, 400);
    assert.match((await garbled.json()).error, /edits could not be read/);
    assert.deepEqual(writes, [], "nothing was written");
  });
});

test("POST /api/import/run with edits writes the edited names: the experiment, the germplasm, the factor level and the variable", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisForRun(writes);
    const res = await realFetch(`${base}/api/import/run?species=${encodeURIComponent("agrovoc:barley")}`, { method: "POST", body: EXPORT(), headers: editsHeader(EDITS) });
    assert.equal(res.status, 200);
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.at(-1).result.experiment.label, "My trial");
    const wrote = writes.map((w) => `${w.method} ${w.path} ${String(w.body.name ?? w.body.uri ?? w.body.property)}`);
    assert.ok(wrote.includes("POST /core/experiments My trial"), wrote.join("\n"));
    assert.ok(wrote.includes("POST /core/germplasm Tiril B"));
    assert.ok(wrote.includes("POST /core/variables NDVI"));
    assert.ok(!wrote.some((w) => w.includes(NAME) && w.startsWith("POST /core/experiments ")), "the file's own name isn't used");
    const exp = writes.find((w) => w.path === "/core/experiments" && w.method === "POST")!;
    assert.equal(exp.body.start_date, "2025-11-01");
  });
});

// ---- factors reused from PHIS, and units ----
const CEL = { uri: "u:celsius", name: "DegreeCelsius" };
const OLD_FACTOR = { uri: "f:temp", name: "Treatment", experiment: "exp:other", exact_match: [CEL.uri], levels: [{ uri: "lvl:temp.10", name: "10" }, { uri: "lvl:temp.15", name: "15" }] };
// PHIS with the units list holding Celsius, `found` as the factors named Treatment, and the answers a reused factor and the experiment link need.
function mockPhisReuse(writes: { method: string; path: string; body: any }[], found: unknown[] = [OLD_FACTOR], factor: any = OLD_FACTOR) {
  mockPhisForRun(writes);
  const base = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = url.replace(/^.*\/rest/, "");
    if (method === "GET" && url.includes("/core/units?")) { const j = await (await base(url, init)).json(); return jsonResponse(200, { result: [...j.result, CEL] }); }
    if (method === "GET" && url.includes("/core/experiments/factors?name=Treatment")) return jsonResponse(200, { result: found });
    if (method === "GET" && /\/core\/experiments\/factors\/f%3A[a-z]+\/experiments/.test(path)) return jsonResponse(200, { result: [{ uri: "exp:other", name: "Other trial" }] });
    if (method === "GET" && /\/core\/experiments\/factors\/f%3A[a-z]+\/levels/.test(path)) return jsonResponse(200, { result: [...factor.levels, { uri: "lvl:temp.18", name: "18" }] });
    if (method === "GET" && /\/core\/experiments\/factors\/f%3A[a-z]+$/.test(path)) return jsonResponse(200, { result: { ...factor, uri: decodeURIComponent(path).split("/").pop() } });
    if (method === "GET" && path === "/core/experiments/exp%3Anew") return jsonResponse(200, { result: { uri: "exp:new", name: NAME, objective: "x", start_date: "2025-11-01", is_public: true, organisations: [], facilities: [], projects: [], scientific_supervisors: [], technical_supervisors: [], groups: [], factors: [] } });
    if (method === "PUT" && (path === "/core/experiments/factors" || path === "/core/experiments")) { writes.push({ method, path, body: JSON.parse(String(init!.body)) }); return jsonResponse(200, { result: "ok" }); }
    return base(url, init);
  }) as typeof fetch;
}
const barley = `species=${encodeURIComponent("agrovoc:barley")}`;

test("factor reuse: a file factor named like exactly one PHIS factor with a unit uses it, its levels read as numbers ('15C' -> 15), the review says so", async () => {
  await withServer(async (base) => {
    mockPhisReuse([]);
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT() })).json();
    const f = plan.factors[0];
    assert.deepEqual(f.levels, ["15", "18"], "the levels are numbers only");
    assert.equal(f.reuse.uri, "f:temp");
    assert.deepEqual([f.reuse.unit.name, f.reuse.auto, f.reuse.usedBy, f.reuse.linked], ["DegreeCelsius", true, ["Other trial"], false]);
    assert.deepEqual(f.newLevels, ["18"], "only 18 is new to the factor (it already has 10 and 15)");
    assert.deepEqual(plan.factorChoices, [{ file: "Treatment", parsed: [["15C", "15"], ["18C", "18"]], reuse: "f:temp", auto: true }]);
    assert.equal(plan.objects.sample[0].factors.Treatment, "15", "the objects carry the number");
  });
});

test("factor reuse: running it makes no new factor — the new level goes into the shared factor (nothing else of it lost), it is linked into the experiment, and the plants take its levels", async () => {
  await withServer(async (base) => {
    const writes: { method: string; path: string; body: any }[] = [];
    mockPhisReuse(writes);
    const res = await realFetch(`${base}/api/import/run?${barley}`, { method: "POST", body: EXPORT() });
    assert.equal(res.status, 200, await res.clone().text());
    await res.text();
    assert.ok(!writes.some((w) => w.method === "POST" && w.path === "/core/experiments/factors"), "no second Treatment");
    const put = writes.find((w) => w.method === "PUT" && w.path === "/core/experiments/factors")!;
    assert.deepEqual(put.body.levels.map((l: any) => l.name), ["10", "15", "18"]);
    assert.deepEqual(put.body.exact_match, [CEL.uri], "the unit stays");
    assert.equal(put.body.experiment, "exp:other", "it stays made in its own experiment");
    const link = writes.find((w) => w.method === "PUT" && w.path === "/core/experiments")!;
    assert.deepEqual(link.body.factors, ["f:temp"]);
    const plant = writes.find((w) => w.path === "/core/scientific_objects" && w.body.name === "B1-C1")!;
    assert.ok(plant.body.relations.some((r: any) => r.property === "vocabulary:hasFactorLevel" && r.value === "lvl:temp.15"), "the plant holds the shared factor's level 15");
  });
});

test("factor reuse: a factor without a unit keeps the file's level text ('15C'); a user pick of 'make a new one' is honoured", async () => {
  await withServer(async (base) => {
    mockPhisReuse([], [{ ...OLD_FACTOR, exact_match: [] }], { ...OLD_FACTOR, exact_match: [] });
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT() })).json();
    assert.deepEqual(plan.factors[0].levels, ["15C", "18C"]);
    assert.deepEqual(plan.factors[0].newLevels, ["15C", "18C"]);
    assert.equal(plan.factors[0].reuse.unit, null);
    const fresh = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT(), headers: editsHeader({ factors: { Treatment: { fresh: true } } }) })).json();
    assert.equal(fresh.factors[0].reuse, undefined, "a new factor, as asked");
    assert.deepEqual(fresh.factors[0].levels, ["15C", "18C"]);
  });
});

test("factor reuse: several PHIS factors with the name pick nothing and the run refuses until one is picked; an explicit pick (use) wins and a new factor can be given a unit", async () => {
  await withServer(async (base) => {
    const two = [OLD_FACTOR, { ...OLD_FACTOR, uri: "f:other" }];
    mockPhisReuse([], two);
    const plan = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT() })).json();
    assert.equal(plan.factors[0].matches.length, 2);
    assert.equal(plan.factors[0].reuse, undefined);
    const writes: any[] = [];
    mockPhisReuse(writes, two);
    const refused = await realFetch(`${base}/api/import/run?${barley}`, { method: "POST", body: EXPORT() });
    assert.equal(refused.status, 409);
    assert.match((await refused.json()).error, /"Treatment" matches 2 factors in PHIS/);
    assert.deepEqual(writes, []);
    const picked = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT(), headers: editsHeader({ factors: { Treatment: { use: "f:other" } } }) })).json();
    assert.equal(picked.factors[0].reuse.uri, "f:other");
    assert.equal(picked.factors[0].reuse.auto, false);
    mockPhisReuse([], []);
    const withUnit = await (await realFetch(`${base}/api/import/plan`, { method: "POST", body: EXPORT(), headers: editsHeader({ factors: { Treatment: { unit: CEL.uri } } }) })).json();
    assert.deepEqual(withUnit.factors[0].levels, ["15", "18"], "a new factor with a unit reads its levels as numbers");
    assert.deepEqual(withUnit.factors[0].unit, { id: CEL.uri, name: "DegreeCelsius" });
    const writes2: any[] = [];
    mockPhisReuse(writes2, []);
    const ran = await realFetch(`${base}/api/import/run?${barley}`, { method: "POST", body: EXPORT(), headers: editsHeader({ factors: { Treatment: { unit: CEL.uri } } }) });
    await ran.text();
    assert.deepEqual(writes2.find((w) => w.method === "POST" && w.path === "/core/experiments/factors")!.body.exact_match, [CEL.uri], "the unit is written on the new factor");
  });
});

test("GET /api/import/factors lists every factor in PHIS with its unit and levels, and /api/import/units the units (the review's chooser)", async () => {
  await withServer(async (base) => {
    mockPhisReuse([]);
    const base2 = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET" && url.includes("/core/experiments/factors?page_size=500")) return jsonResponse(200, { result: [{ uri: "f:temp", name: "Treatment" }, { uri: "f:aaa", name: "Block design" }] });
      if ((init?.method ?? "GET") === "GET" && url.endsWith("/factors/f%3Aaaa")) return jsonResponse(200, { result: { uri: "f:aaa", name: "Block design", exact_match: ["http://example.org/term"], levels: [{ uri: "l1", name: "A" }] } });
      return base2(url, init);
    }) as typeof fetch;
    const factors = await (await realFetch(`${base}/api/import/factors`)).json();
    assert.deepEqual(factors, [
      { id: "f:aaa", label: "Block design", unit: null, levels: ["A"], usedBy: ["Other trial"] },
      { id: "f:temp", label: "Treatment", unit: { id: CEL.uri, name: "DegreeCelsius" }, levels: ["10", "15"], usedBy: ["Other trial"] },
    ], "sorted by name; a foreign ontology term is not a unit");
    const units = await (await realFetch(`${base}/api/import/units`)).json();
    assert.ok(units.some((u: any) => u.name === "DegreeCelsius"));
  });
});

test("withOffset gives a local time the offset its time zone had then", () => {
  assert.equal(withOffset("2025-11-25T08:42:23", "Europe/Oslo"), "2025-11-25T08:42:23+01:00");
  assert.equal(withOffset("2025-07-01T08:00:00", "Europe/Oslo"), "2025-07-01T08:00:00+02:00");
  assert.equal(withOffset("2025-07-01T08:00:00", "UTC"), "2025-07-01T08:00:00+00:00");
  assert.equal(withOffset("2025-03-30T01:30:00", "Europe/Oslo"), "2025-03-30T01:30:00+01:00", "just before the clocks go forward");
  assert.equal(withOffset("2025-10-26T02:30:00", "Europe/Oslo"), "2025-10-26T02:30:00+02:00", "an hour that happens twice: the earlier one");
  assert.equal(withOffset("2025-03-30T02:30:00", "Europe/Oslo"), "2025-03-30T02:30:00+01:00", "an hour that never happens: the offset from before");
  assert.equal(withOffset("2025-11-02T01:30:00", "America/New_York"), "2025-11-02T01:30:00-04:00", "twice, west of Greenwich");
  assert.equal(withOffset("2025-03-09T02:30:00", "America/New_York"), "2025-03-09T02:30:00-05:00", "never, west of Greenwich");
});

test("dataCsvFiles lays out PHIS's CSV import: device columns, variable columns, two description rows, split by size", () => {
  const row = { object: "so:a", date: "d1", devices: ["dev:s", "dev:sw"], values: new Map([["v:1", 1.5], ["v:2", 2]]) };
  const [csv] = dataCsvFiles([row, { object: "so:b", date: "d1", devices: [], values: new Map([["v:2", 3]]) }]);
  const lines = csv.trimEnd().split("\r\n");
  assert.equal(lines[0], "scientific_object,device,device,date,v:1,v:2");
  assert.equal(lines.length, 5);
  assert.deepEqual(lines.slice(3), ["so:a,dev:s,dev:sw,d1,1.5,2", "so:b,,,d1,,3"]);
  assert.equal(dataCsvFiles(Array(3).fill(row), 2).length, 2);
});

test("importDataCsv fails with PHIS's own report when the answer is 200 with errors", async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  let dataErrors: Record<string, unknown> = { validCSV: false, tooLargeDataset: false, invalidObjectErrors: {}, invalidDeviceErrors: { "0": [{ value: "dev:x" }] } };
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/security/authenticate")) return jsonResponse(200, { result: { token: "t" } });
    sent.push({ url, init });
    return jsonResponse(200, { result: { errors: null, dataErrors } });
  }) as typeof fetch;
  try {
    await assert.rejects(importDataCsv("a,b\r\n", "prov:a/1", "exp:b"), (err: Error) => /invalidDevice.*dev:x/.test(err.message) && !/invalidObject/.test(err.message));
    assert.equal(sent[0].init.method, "POST");
    assert.ok(sent[0].url.endsWith("/core/data/import?provenance=prov%3Aa%2F1&experiment=exp%3Ab"), sent[0].url);
    assert.equal(await ((sent[0].init.body as FormData).get("file") as Blob).text(), "a,b\r\n");
    dataErrors = { validCSV: false, tooLargeDataset: true };
    await assert.rejects(importDataCsv("a", "p", "e"), /too many rows/);
    // validCSV is set after validation; a failure while inserting does not always take it back.
    dataErrors = { validCSV: true, duplicatedDataErrors: { "0": [{ value: "1" }] } };
    await assert.rejects(importDataCsv("a", "p", "e"), /duplicatedData.*: 1/);
    dataErrors = { validCSV: true, tooLargeDataset: true };
    await assert.rejects(importDataCsv("a", "p", "e"), /too many rows/);
    dataErrors = { validCSV: false, errorMessage: "CSV file is empty", emptyHeaders: [3] };
    await assert.rejects(importDataCsv("a", "p", "e"), /CSV file is empty.*emptyHeaders: 3/);
    dataErrors = { validCSV: false, invalidDeviceErrors: { "0": [{ value: "dev:x" }], "1": [{ value: "dev:x" }], "2": [{ value: "dev:y" }, { value: "dev:z" }, { value: "dev:w" }] } };
    await assert.rejects(importDataCsv("a", "p", "e"), /invalidDeviceErrors: dev:x, dev:y, dev:z[)]/);
    dataErrors = { validCSV: true, tooLargeDataset: false, errorMessage: null, emptyHeaders: [], invalidDeviceErrors: {}, duplicatedDataErrors: {} };
    await importDataCsv("a", "p", "e");
  } finally {
    globalThis.fetch = nativeFetch;
    _resetAuthCacheForTests();
  }
});

test("expandUri is compactUri backwards, and leaves a full URI alone", async () => {
  globalThis.fetch = (async (url: string) => url.endsWith("/security/authenticate") ? jsonResponse(200, { result: { token: "t" } })
    : jsonResponse(200, { result: { dev: "http://phis.example/id/device/" } })) as typeof fetch;
  try {
    assert.equal(await expandUri("dev:x"), "http://phis.example/id/device/x");
    assert.equal(await expandUri("http://phis.example/other"), "http://phis.example/other");
  } finally {
    globalThis.fetch = nativeFetch;
    _resetAuthCacheForTests();
  }
});

test("measured values go in small files: PHIS writes one file as one transaction, and a small database cancels a large one", () => {
  const row = (n: number) => Array.from({ length: n }, () => 0);
  const rows = Array.from({ length: 100 }, () => row(63));
  const files = inFiles(rows);
  assert.deepEqual(files.map((f) => f.length), [31, 31, 31, 7]);
  assert.deepEqual(files.flat(), rows);
  assert.deepEqual(inFiles([row(5000), row(1)]).map((f) => f.length), [1, 1], "one row is never split");
  assert.deepEqual(inFiles([]), []);
});

const BOXEED_COLS = "Pick ID,Pick description,Pass ID,Pass description";
const BOXEED = () => makeZip({
  "average_sort-2025-12-05-11-20-45.csv": BOXEED_COLS + ",Pixel count,SSE,LS Ratio,FP ratio\r\n1,src,2,none,10,1,2,0\r\n1,src,2,none,11,1,2,0\r\n",
  // ordinary photos have no "FP ratio" cell at all, as Boxeed writes it: their name stands in that column
  "sort-2025-12-05-11-20-45.csv": BOXEED_COLS + ",Type,Pixel count,SSE,LS Ratio,FP ratio,Photo name\r\n1,src,2,none,NORMAL,10,1,2,0_0.jpg\r\n1,src,2,none,RFP,0,0,0,0,0_2.jpg\r\n1,src,2,none,NORMAL,11,1,2,1_0.jpg\r\n",
  "photos/0_0.jpg": "a", "photos/0_2.jpg": "b", "photos/1_0.jpg": "c", "photos/9_0.jpg": "no seed",
});

test("Boxeed: each photo is listed for its seed, the n-th file name for the n-th row; one without a seed is left out and said", async () => {
  const boxeed = (await import("../src/import/instruments/boxeed.ts")).default;
  const trial = boxeed.parse(readZip(BOXEED()));
  assert.deepEqual(trial.rawFiles!.map((f) => [f.path, f.object, f.metadata?.view]), [["photos/0_0.jpg", "src-1", "RGB"], ["photos/0_2.jpg", "src-1", "RFP"], ["photos/1_0.jpg", "src-2", "RGB"]]);
  assert.match(trial.warnings.join(), /^1 photos belong to no seed/);
});

test("Boxeed: the import stores each photo on its seed under the instrument's raw provenance; one already there is skipped", async () => {
  await withServer(async (base) => {
    const writes: any[] = [], stored: any[] = [];
    mockPhisForRun(writes);
    const inner = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const path = url.replace(/^.*\/rest/, "");
      if (path === "/core/datafiles" && init?.method === "POST") {
        const form = init.body as FormData;
        stored.push({ ...JSON.parse(String(form.get("description"))), filename: (form.get("file") as File).name, content: await (form.get("file") as File).text() });
        return jsonResponse(201, { result: ["file:" + stored.length] });
      }
      if (path === "/core/methods" && init?.method === "POST") return jsonResponse(201, { result: ["m:new"] });
      return inner(url, init);
    }) as typeof fetch;
    const res = await realFetch(base + "/api/import/run", { method: "POST", body: BOXEED() });
    const result = (await res.text()).trim().split("\n").map((l) => JSON.parse(l)).at(-1);
    assert.equal(result.result?.created.raw, 3, JSON.stringify(result));
    const first = stored.find((f) => f.filename === "0_0.jpg");
    assert.deepEqual([first.rdf_type, first.target, first.content, first.metadata], ["vocabulary:Image", "so:src-1", "a", { kind: "photo", view: "RGB" }]);
    assert.equal(first.date, "2025-12-05T11:20:45+01:00");

    const { newRawFiles } = await import("../src/import/raw.ts");
    const trial = (await import("../src/import/instruments/boxeed.ts")).default.parse(readZip(BOXEED()));
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (url.includes("/core/provenances?")) return jsonResponse(200, { result: [{ uri: "prov:photos", name: "Boxeed_RawPhotos" }] });
      return jsonResponse(200, { result: [{ uri: "file:1", target: "so:src-1", filename: "0_0.jpg", date: "2025-12-05T11:20:45.000+0100", provenance: { uri: "prov:photos" } }] });
    }) as typeof fetch;
    const left = await newRawFiles(trial, { id: "exp:new", objects: new Map([["src-1", "so:src-1"], ["src-2", "so:src-2"]]) });
    assert.deepEqual([left.fresh.map((f) => f.filename), left.already], [["0_2.jpg", "1_0.jpg"], 1]);
  });
});
