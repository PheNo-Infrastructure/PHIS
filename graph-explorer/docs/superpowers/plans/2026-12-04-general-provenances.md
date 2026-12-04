# General Provenances Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The import writes values under a shared, general provenance, and any single import can still be undone.

**Architecture:** Deletion is made safe first. Then values move from `POST /core/data` (JSON) to PHIS's CSV import `POST /core/data/import`, which gives each file a `batchUri`; devices become CSV `device` columns; who ran the import goes in the annotation.

**Tech Stack:** Node (strip-types TypeScript), no framework, one page `public/index.html`, `node:test`, Playwright.

**Spec:** `graph-explorer/docs/superpowers/specs/2026-12-04-general-provenances-design.md`

## Global Constraints

- All paths below are relative to `graph-explorer/`. Branch: `graph-explorer/general-provenance`. Never merge to `main` (that deploys) without the owner's say.
- No new dependencies. No emojis. Page fetches stay relative (`api/...`).
- Every `DELETE /core/data` the new code sends carries `experiment` AND `provenance`; with a batch, also `batch_uri`.
- Existing data and provenances are not migrated.
- A portal-made per-import provenance (legacy) is one whose description matches `/^Imported from .+ by the Graph Explorer: /`. Everything else is never deleted as a side effect.
- Default general provenance names: HortControl `PlantEye_Parameters`, Boxeed `Boxeed_Parameters`.
- PHIS CSV import limit: 10000 data rows per file.
- Run only the tests you touch while building: `node --experimental-strip-types --env-file=.env --test --test-name-pattern="..." test/<file>.test.ts`. Never script an unbounded edit of `public/index.html`; check `git diff --stat`.
- Commit messages end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.

## Review Focus

- A general provenance used by only the experiment being deleted: it survives (Task 1).
- Two experiments (or institutions) under one provenance: deleting one's values leaves the other's (Task 2).
- A file with two sensors measuring the same plant, trait and time: both values are written, not dropped as a contradiction (Task 4).
- PHIS answers 200 to the CSV import but reports errors: the run fails and shows them (Task 3).
- Scan times on either side of a daylight-saving change get the right offset (Task 3).

---

### Task 1: Experiment delete keeps general provenances

**Files:** Modify `src/import/measurements.ts`, `src/routes/experiment-delete.ts`; test `test/backend.test.ts`

**Interfaces:** Produces `isPerImportProvenance(p: Record<string, unknown>): boolean` in `measurements.ts`.

- [ ] **Step 1: Change the tests.** In `delete an experiment and everything in it: ...`, give the mocked provenance list two entries and expect only the legacy one to go:

```ts
return list([
  { uri: "prov-1", name: "Import", description: "Imported from TraitFinder by the Graph Explorer: 336 values" },
  { uri: "prov-gen", name: "PlantEye_Parameters", description: "Plant phenotypic parameters" },
]);
// preview.provenances stays ["Import", "PlantEye_Parameters"]
// result: provenances: 1, kept: ["PlantEye_Parameters"]
// calls: "DELETE /core/provenances/prov-1" only; no call names prov-gen
```
Give any other experiment-delete test that expects a provenance to be deleted the same legacy description.
- [ ] **Step 2: Run, expect FAIL** (`--test-name-pattern="delete an experiment"`).
- [ ] **Step 3: Implement.** In step 2 of the delete run, delete a provenance only when `isPerImportProvenance(p)` and it has no values; otherwise push to `kept`. Find where the page words `kept` and make it read as "kept provenances", not "shared with another experiment".
- [ ] **Step 4: Run, expect PASS. Commit** `fix(graph-explorer): experiment delete keeps general provenances`.

### Task 2: Delete values per experiment or per import

**Files:** Create `src/routes/provenance-values.ts`; modify `src/index.ts` (register it beside `handleExperimentDelete`), `src/node-types.ts` (remove the provenance `deleteBlockFix`; keep `deleteBlockedBy`), `public/index.html`; test `test/backend.test.ts`, `test/e2e.test.ts`

**Interfaces:** Produces
- `GET /api/provenance-values?id=<prov>` → `{ total: number, experiments: { experiment: string, name: string, count: number, imports: { batch: string, issued: string, count: number }[] }[] }`
- `DELETE /api/provenance-values?id=<prov>&experiment=<exp>[&batch=<uri>]` → `{ deleted: number }`; 400 without `id` or `experiment`.

PHIS calls: `POST /core/data/count?provenances=&experiments=[&batch_uri=]&count_limit=10000000` (body `[]`), `GET /core/experiments?page_size=1000`, `GET /core/data/batch_history?page_size=500`, `POST /core/data/search?provenances=&batch_uri=&page_size=1` (body `[]`; the row's `provenance.experiments[0]` says whose batch it is), `DELETE /core/data?experiment=&provenance=[&batch_uri=]`, `GET`/`DELETE /core/data/batch_history/{uri}`, `DELETE /core/documents/{documentUri}`.

- [ ] **Step 1: Write the failing backend test** `provenance values: listed per experiment and import; deleting one leaves the others and removes that import's stored file`. Fake PHIS: experiments `e-1`, `e-2` (and `e-3` with no values); histories `b-1` (e-1, 10 values, documentUri `doc-1`), `b-2` (e-2, 5 values).

```ts
assert.equal(list.total, 15);
assert.deepEqual(list.experiments.map((e) => [e.experiment, e.count, e.imports.map((i) => i.batch)]), [["e-1", 10, ["b-1"]], ["e-2", 5, ["b-2"]]]);
assert.equal((await del("id=prov-1")).status, 400);
assert.equal((await del("id=prov-1&experiment=e-1&batch=b-1")).status, 200);
assert.deepEqual(writes, ["DELETE /core/data?experiment=e-1&provenance=prov-1&batch_uri=b-1", "DELETE /core/documents/doc-1", "DELETE /core/data/batch_history/b-1"]);
writes.length = 0;
await del("id=prov-1&experiment=e-2");
assert.equal(writes[0], "DELETE /core/data?experiment=e-2&provenance=prov-1");
assert.ok(writes.every((w) => !w.includes("e-1")));
```
In the existing `provenance page: ...` test remove the `deleteFix` assertions and the delete-fix call; `deleteBlocked` stays.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement the route.** Counts 4 at a time (`ponytail:` comment: one count per experiment; use a PHIS aggregate if experiments reach the hundreds). A history's document and the history are removed only when that batch then counts 0 values; a failure removing them does not fail the request (PHIS answered 500 once on a history delete). A whole-experiment delete cleans up that experiment's batches the same way.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: e2e test** `e2e: a provenance lists its values per experiment and import, and deleting asks first with the count` (routes mocked): the provenance's detail shows a "Values" section; each experiment row reads its name and count with "Delete these values"; each import under it reads its date and count with "Undo this import"; a click shows a confirm naming experiment and count ("Measured values are research data: they can't be recovered."); only after confirming is the `DELETE` sent with `experiment` (and `batch`).
- [ ] **Step 6: Implement the section** in `public/index.html`, using the same confirm pattern as `deleteFixBtn` (~line 3592). Load it when a provenance's detail is shown; refresh it after a delete.
- [ ] **Step 7: Run both tests, expect PASS. Commit** `feat(graph-explorer): delete a provenance's values per experiment or per import`.

### Task 3: Write values through the CSV import

**Files:** Create `src/import/data-csv.ts`; modify `src/opensilex.ts`; test `test/import.test.ts`

**Interfaces:** Produces
- `authedPostForm(urlPath: string, form: FormData): Promise<{ result: unknown }>` and `expandUri(uri: string): Promise<string>` (reverse of `compactUri`, same name-space table) in `opensilex.ts`.
- `withOffset(local: string, timeZone: string): string`
- `type Row = { object: string; date: string; devices: string[]; values: Map<string, number> }` (all URIs expanded; `values` keyed by variable URI)
- `dataCsvFiles(rows: Row[], maxRows = 10000): string[]`
- `importDataCsv(csv: string, provenance: string, experiment: string): Promise<void>`

CSV layout (tested on phis-test): line 1 `scientific_object,device,...,date,<variable uri>,...` with as many `device` columns as the longest `devices`; lines 2 and 3 are description rows PHIS skips; then data. A missing device or value is an empty cell (PHIS skips empty values).

- [ ] **Step 1: Failing tests**

```ts
assert.equal(withOffset("2025-11-25T08:42:23", "Europe/Oslo"), "2025-11-25T08:42:23+01:00");
assert.equal(withOffset("2025-07-01T08:00:00", "Europe/Oslo"), "2025-07-01T08:00:00+02:00");
assert.equal(withOffset("2025-07-01T08:00:00", "UTC"), "2025-07-01T08:00:00+00:00");

const [csv] = dataCsvFiles([
  { object: "so:a", date: "d1", devices: ["dev:s", "dev:sw"], values: new Map([["v:1", 1.5], ["v:2", 2]]) },
  { object: "so:b", date: "d1", devices: [], values: new Map([["v:2", 3]]) },
]);
const lines = csv.trimEnd().split("\r\n");
assert.equal(lines[0], "scientific_object,device,device,date,v:1,v:2");
assert.equal(lines.length, 5);
assert.deepEqual(lines.slice(3), ["so:a,dev:s,dev:sw,d1,1.5,2", "so:b,,,d1,,3"]);
assert.equal(dataCsvFiles(Array(3).fill(row), 2).length, 2);
```
and `importDataCsv fails with PHIS's own report when the answer is 200 with errors`: fake answers `{ result: { dataErrors: { validCSV: false, invalidDeviceErrors: { "0": [{ value: "dev:x" }] } } } }` and the rejection message matches `/invalidDevice.*dev:x/`; `validCSV: true` resolves. Also assert the request is `POST /core/data/import?provenance=...&experiment=...` with a `file` form part.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** `withOffset` via `Intl.DateTimeFormat` with `timeZoneName: "longOffset"`. `importDataCsv` succeeds only when `result.dataErrors.validCSV === true`; otherwise throw `OpenSilexError(409, ...)` naming the non-empty error groups, first 3 values, and "too many rows" for `tooLargeDataset`.
- [ ] **Step 4: Run, expect PASS. Commit** `feat(graph-explorer): write measured values through PHIS's CSV import`.

### Task 4: The run uses a general provenance

**Files:** Modify `src/import/plugins.ts` (`TrialData.provenance?: string`), `src/import/instruments/hortcontrol.ts`, `boxeed.ts`, `src/import/plan.ts`, `src/import/run.ts`, `src/import/measurements.ts`, `src/routes/import.ts`; test `test/import.test.ts`

**Interfaces:**
- Consumes Task 1 `isPerImportProvenance`, Task 3 all.
- `plan.provenance = { options: { id: string; label: string }[]; matched?: string; defaultName: string }` — options are all PHIS provenances except legacy ones; `matched` is the one whose trimmed name equals `defaultName`, ignoring case; `defaultName` is `trial.provenance`, else `` `${trial.source ?? plugin.label}_Parameters` ``.
- `plan.sensors: string[]` — distinct `metadata.sensor` in the values, sorted.
- `Choices` gains `provenance?: string; newProvenance?: string; sensorDevices?: Record<string, string>`; query `provenance=`, `newProvenance=`, repeated `sensorDevice=<sensor>=<device uri>`.
- `createGeneralProvenance(name: string, source: string): Promise<string>` replaces `createProvenance`: body `{ name, description: "Values from <source> exports.", prov_activity: [{ rdf_type: "http://www.w3.org/ns/prov#Activity" }] }`, no agents. `writeValues` and `VALUES_AT_ONCE` go.

Rules:
- Neither `provenance` nor `newProvenance`: use `matched`, else create `defaultName`.
- Blockers before the first write: unknown `provenance`; blank `newProvenance`; `newProvenance` equal to an existing name; with 2+ sensors, a sensor without a device, an unknown device, or one device for two sensors (message names the sensor).
- Row = one object + date + sensor. `devices` = the sensor's device first (only with 2+ sensors), then the picked devices.
- `checkMeasurements` keys on object, variable, date AND `metadata.sensor`.
- Annotation: targets the experiment only; written when `note`, or a person was picked, or there is exactly one sensor; text adds `Run by <person label>.` and `PlantEye sensor: <x>.`
- The run's total and progress count one step per CSV file, plus one if a provenance is created.
- The rewritten header comment of `measurements.ts` states the new write path.

- [ ] **Step 1: Failing tests.** `mockPhisForRun`: when `init.body instanceof FormData`, record `body = { csv: await (body.get("file") as Blob).text() }` and answer `/core/data/import` with `{ result: { dataErrors: { validCSV: true } } }`; add `/core/provenances` GET (list) and `/ontology/name_space` to the shared lists. Update the ordering and fill tests to expect `POST /core/data/import?...` instead of `/core/data`. Replace the "with choices" provenance assertions and add:

```ts
// no PHIS provenance of that name: created once, general, without agents
assert.deepEqual(writes.find((w) => w.path === "/core/provenances")!.body, { name: "PlantEye_Parameters", description: "Values from TraitFinder exports.", prov_activity: [{ rdf_type: "http://www.w3.org/ns/prov#Activity" }] });
// PHIS has it: reused, nothing created
assert.equal(writes.some((w) => w.path === "/core/provenances"), false);
assert.match(importPath, /^\/core\/data\/import\?provenance=prov%3Aplanteye&experiment=exp%3Anew$/);
// devices are columns; the person and the one sensor are in the annotation, which targets the experiment only
assert.match(csv.split("\r\n")[0], /^scientific_object,device,device,date,/);
assert.deepEqual(note.targets, ["exp:new"]);
assert.match(note.description, /Run by .+\. .*PlantEye sensor: A\./);
```
New test with a two-sensor file (same plant, trait, time, sensors A and B, different values): plan has `sensors: ["A","B"]` and no contradictions; run without `sensorDevice` is 409 naming sensor A with no writes; with both, the CSV has two rows for that plant, each starting with its own sensor device. Test that a legacy provenance is not among `plan.provenance.options`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all of `test/import.test.ts`, `hortcontrol`, `boxeed`, expect PASS. Commit** `feat(graph-explorer): import under a general provenance, one batch per file`.

### Task 5: The review offers the provenance and the sensors

**Files:** Modify `public/index.html` (`importChoicesHtml` ~5847, `wireImportRun` ~5954, `CHOICE_IDS` ~5557); test `test/e2e.test.ts`

**Interfaces:** Consumes Task 4 `plan.provenance`, `plan.sensors`, the query parameters.

- [ ] **Step 1: Failing e2e test** `e2e: the import review preselects the general provenance, can name a new one, and asks for a device per sensor only when there are several`:
  - with values: a field "Provenance" (`#importProvenance`) preselects `matched`; without a match it preselects "New: PlantEye_Parameters"; choosing "New..." shows `#importNewProvenance`, with the note "A new provenance is for a change in how values are calculated, not for a new date or site."
  - one sensor: no sensor fields; two: one select per sensor labelled "Sensor A", Run disabled until each has a device.
  - the run URL carries `provenance=` or `newProvenance=`, and `sensorDevice=A%3D...`.
  - without values: no provenance field.
  - the choices survive a plan re-render.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Change the annotation checkbox text to "Record this import as an annotation on the experiment (files, what was written, what was left out, warnings)" and add the note "Who ran it and the sensor are recorded in that annotation, so it is written whenever either is known." Update the other mocked import plans in e2e as needed.
- [ ] **Step 4: Run, expect PASS. Commit** `feat(graph-explorer): choose the provenance and sensor devices in the import review`.

### Task 6: Verify and document

**Files:** Modify the spec's status line, `docs/superpowers/graph-explorer-a-z.md` (Import and provenance rows)

- [ ] **Step 1:** `npm test` — everything passes.
- [ ] **Step 2: Live check on phis-test only** (confirm `PHIS_HOST` is `http://20.23.34.101`). Through the running portal, import a small CSV into a new `ZZ` experiment under a new `ZZ` provenance with a throwaway device, using a listed (prefixed) device; import a second scan date; undo only the second; check the first remains. Confirm: `validCSV` is true on success; the count by `batch_uri` matches. Delete only URIs this step created, then check the total value count equals the count before.
- [ ] **Step 3: Commit and push.** Report to the owner; merging to `main` deploys and is the owner's call.

## Known side effects (PHIS behaviour, accepted)

- The CSV import links each variable to the devices in the file.
- Experiment delete still leaves the stored CSV copies of its imports in PHIS. `ponytail:` clean them there if they pile up.
