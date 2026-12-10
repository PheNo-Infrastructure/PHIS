# Every data file in the portal: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every PHIS data file can be opened in the portal, is listed where it belongs, and a native PlantEye `.ply` can be prepared into a scan that behaves like an imported one.

**Architecture:** A new `data_file` page type in `src/node-types.ts`; one new route file `src/routes/files.ts` for the file lists (Browse groups, an experiment's files, "Other files"); the scan routes learn one new label, `original`; the page side lives in `src/raw-ui.js` (lists, prepare) and small hooks in `public/index.html`.

**Tech Stack:** Node + TypeScript server (no framework), one HTML page, `node:test`, Playwright.

**Spec:** `graph-explorer/docs/superpowers/specs/2026-12-10-data-files-design.md`

## Global Constraints

- The graph does not change (GraphDB only).
- Never change or delete a file the portal did not make. A native original is only read.
- No second PHIS record for one stored file.
- PHIS gives no file size: show none.
- Portal files are those under an instrument plugin's raw provenance (`rawFiles` in `src/raw-files.ts`) with `metadata.kind` in `original | view | top | photo`.
- Page fetches stay relative (`api/...`). Any cache holding PHIS data is keyed with `accountKey()`.
- Tests: backend tests stub `globalThis.fetch` like `test/backend.test.ts` "scans: an upload becomes…"; e2e tests stub `api/...` with `page.route` and wait with `idle(page)`, never fixed sleeps. Run only the tests you touch; the whole suite once at the end.
- Never script a multi-line edit of `public/index.html` with an unbounded slice; check `git diff --stat` after each edit.

---

### Task 1: The data file page (server)

**Files:** modify `src/node-types.ts` (new `data_file` entry next to `document`); test in `test/backend.test.ts`.

**Interfaces:**
- Produces: `GET /api/node-detail?type=data_file&id=<uri>` →
  `{ uri, typeName, actions: [], facts, relations }` where
  - `facts`: `Date` (`YYYY-MM-DD HH:MM`, UTC as stored), `Kind` (`raw file (.ply)`, `image (.png)`, … from the file name's extension), `Stored by` (`the portal` when the file's provenance is a raw provenance and `metadata.kind` is set, else `uploaded in PHIS`), then one fact per `metadata` key except `kind`, `scan`, `scanned`, `original`.
  - `relations` (read-only `queryRelations`, in this order): `About` (type `scientific_object`, the `target` when it is a scientific object, label = its name), `Experiment` (type `experiment`, every `provenance.experiments`, label = name), `Provenance` (type `provenance`, label = name).
  - When `target` is an experiment, `About` is empty and the experiment shows under `Experiment` only.
- `getUrl: (id) => /core/datafiles/<id>/description`; `putUrl: ""`, `deleteUrl: () => ""`, `actions: []`.

- [ ] **Test:** `data file page: facts, and links to its object, experiment and provenance; a target that is the experiment is not repeated` — stub `/core/datafiles/f-1/description` (the description read on phis-test 2026-12-10: target `so-block_2`, provenance `prov-raw` with experiments `[exp-1]`, metadata `{ kind: "original", scan, scanned, sha256: "abc" }`, filename `2_20260108T115229.ply`), the object, experiment and provenance lookups. Assert `facts` deep-equals `[{label:"Date",value:"2026-01-08 11:52"},{label:"Kind",value:"raw file (.ply)"},{label:"Stored by",value:"the portal"},{label:"sha256",value:"abc"}]` and the three relation groups' `items` ids are `so-block_2`, `exp-1`, `prov-raw`. Second case: target `exp-1`, no metadata, other provenance → `About` has no items, `Stored by` = `uploaded in PHIS`.
- [ ] **Implement** the `data_file` entry. Look the object up with `/core/scientific_objects/<uri>` (skip on 404: not an object); reuse the existing name lookups for experiment and provenance.
- [ ] **Run** `node --experimental-strip-types --env-file=.env --test --test-name-pattern="data file page" test/backend.test.ts` → pass. Commit.

### Task 2: Browse > Data files, grouped by experiment (server)

**Files:** create `src/routes/files.ts` (`handleFiles`), register it in `src/index.ts` before `handleList`; remove `"/api/datafiles"` from `listRoutes` in `src/routes/list.ts`; test in `test/backend.test.ts`.

**Interfaces:**
- `GET /api/datafiles` → `Row[]`: one `{ id: "cat-datafiles/<experiment uri>", type: "category", label: <experiment name>, hint: "<n> files" }` per experiment with `n > 0` (n from `/core/datafiles/count?experiments=<uri>`), by label, then `{ id: "cat-datafiles/none", type: "category", label: "Not in an experiment", hint: "files with no experiment" }`.
- `GET /api/datafiles?experiment=<uri | none>` → `Row[]` `{ id: <file uri>, type: "data_file", label: "<filename> · <object name>" }` (just `<filename>` when the target is the experiment or unknown), every file (all pages, via `dataFiles` in `src/raw-files.ts`), by label. `none` = every file whose `provenance.experiments` is empty.
- Experiments come from `/core/experiments?page_size=500` (the large-lists TODO covers that cap).

- [ ] **Test:** `browse data files: one row per experiment with files, then Not in an experiment; an experiment's rows name the object` — stub two experiments (counts 2 and 0), the count call, and the files of `exp-1` (one on `so-1` named `B1`, one on `exp-1`). Assert the groups list is exactly `[{id:"cat-datafiles/exp-1",type:"category",label:"Exp one",hint:"2 files"},{id:"cat-datafiles/none",…}]` and the `exp-1` rows are `["a.ply · B1", "b.xlsx"]`.
- [ ] **Implement** `handleFiles` for these two forms.
- [ ] **Run** the test by name → pass. Commit.

### Task 3: Browse loads an experiment's files when opened (page)

**Files:** modify `public/index.html` (`itemsForPane`, ~line 1594); test in `test/e2e.test.ts`.

**Interfaces:**
- Consumes: Task 2's two forms.
- `itemsForPane()`: when the current pane is a category whose id starts with `cat-datafiles/` and `CATEGORY_ITEMS[id]` is undefined, set it to `[]`, fetch `api/datafiles?experiment=<rest of id>` (`none` stays `none`), store the rows, `render()`. While loading, the list shows the existing empty hint text replaced by `Loading…`.
- The empty-state text for `cat-datafiles` ("PHIS holds no data files yet…") becomes `No data files in PHIS.`

- [ ] **Test:** `e2e: Browse > Data files lists one row per experiment and opens one experiment's files` — route `api/datafiles` (groups) and `api/datafiles?experiment=exp-1` (two rows); go Browse › Data › Data files; assert rows `Exp one` (hint `2 files`) and `Not in an experiment`; open `Exp one`; assert the two file rows; opening a file row shows the page with title = the file name.
- [ ] **Implement.**
- [ ] **Run** the test by name → pass; `git diff --stat` shows only the intended lines. Commit.

### Task 4: "Other files in PHIS" on object and experiment pages

**Files:** `src/routes/files.ts` (new form), `src/raw-ui.js` (`loadOtherFiles`), `public/index.html` (placeholders + calls next to `loadScans` / `loadExperimentScans`, ~lines 2917, 3126, 4123); tests in both test files.

**Interfaces:**
- `GET /api/files?experiment=<uri>[&target=<uri>]` → `{ files: { id, name, date, target, targetName, image: boolean }[] }`, newest first: the experiment's files (or that target's files in it) **minus** portal files (Global Constraints) **minus** native originals that a portal file names in `metadata.original`. `image` = extension `jpg | jpeg | png`. `targetName` from the experiment's objects (reuse `targets()` in `src/routes/scans.ts`; export it).
- Page: object box gets `<div data-files-exp="<experiment>"></div>` after the photos placeholder; experiment page gets `<div class="rel-group" data-exp-files="<experiment>"></div>` after `data-exp-scans`. `loadOtherFiles(item)` fills either, or removes it when `files` is empty.
- Block: label `Other files in PHIS · <n>`; one `.scan-row` per file: picture (images, `api/scans/content?id=`), name, `<small>` with `on <targetName> · ` (experiment page only) and the date `D Mon YYYY HH:MM`; button `View` (image, opens full screen) or `Download` (`api/scans/content?id=`); the name opens the file's page (`openFromPhis("data_file", id)`). Over 6 rows: a find box and `<shown> of <n>` like `.box-tools`.

- [ ] **Tests:** backend `other files: portal scans, photos and prepared originals are left out; a native file stays` (stub: a portal original, view and photo, a native `.ply` named by a view's `original`, a native `.jpg`, a native `.xlsx`; expect exactly the `.jpg` and `.xlsx`, newest first, `image` true for the `.jpg`). e2e `e2e: an object's page and its experiment's page list the other files PHIS holds there` (route `api/files*`; assert label `Other files in PHIS · 2`, a `View` and a `Download` button, and no block when the route answers `{files: []}`).
- [ ] **Implement.**
- [ ] **Run** both tests by name → pass; `git diff --stat`. Commit.

### Task 5: Prepare a native PlantEye `.ply` (server)

**Files:** `src/routes/scans.ts`; test in `test/backend.test.ts`.

**Interfaces:**
- `POST /api/scans/file` accepts an optional `original=<file uri>` for `kind=view|top`; it is stored as `metadata.original`.
- `scansOf` and `scansIn`: a scan whose files carry `metadata.original` and have no portal original gets `original` = that uri (so "Download the original" and the experiment's list work unchanged).
- `GET /api/scans/prepared?file=<uri>` → `{ prepared: boolean, scan?: string, experiment?: string, scanned?: string }`: prepared when any portal file in the file's experiment has `metadata.original` = it (compared with `compactUri`).
- `DELETE /api/scans` is unchanged: it only lists `rawFiles`, so a native original is never deleted.

- [ ] **Test:** `scans from a native original: copies point at it, the scan shows it as its original, prepared says so, delete leaves it` — stub a native original `nat-1` (other provenance) and the copies stored through `/api/scans/file?...&original=nat-1`; assert stored metadata has `original: "nat-1"`, `/api/scans?object=…` returns `original: "nat-1"`, `/api/scans/prepared?file=nat-1` → `{prepared:true,…}`, and the DELETE never calls `/core/datafiles/nat-1`.
- [ ] **Implement.**
- [ ] **Run** by name → pass. Commit.

### Task 6: Prepare 3D view on the file page (page)

**Files:** `src/raw-ui.js` (`prepareNativeScan(file)`), `public/index.html` (data file page buttons in `renderDetail`, ~line 3827); test in `test/e2e.test.ts`.

**Interfaces:**
- Consumes: Task 1 (page), Task 5 (`prepared`, `original`), the reader in `src/import/instruments/hortcontrol.raw.js` (`RAW_READERS` entry: `file`, `info`, `parse`, `partsOf`), `splitByUnit`, `viewingCopy`, `topPng`, `scanTargets`.
- Data file page buttons, under the title: `View` (image) or `Download`; for a `.ply` not stored by the portal: `Prepare 3D view` until `prepared`, then `Open 3D view` (opens the scan's object with that scan, as the experiment's scan rows do).
- `prepareNativeScan(file)`: download `api/scans/content?id=`; `reader.parse` (a parse error → toast `This .ply is not a PlantEye scan, so there is no 3D view of it.`, nothing written); `scan` = `reader.info(filename)?.scan` else the date as `YYYYMMDDTHHMMSS`; `scanned` = the file's target; plants = `reader.partsOf(scanned, await scanTargets(experiment))`; one `view` + `top` per plant when plants and parts pair one to one, else one pair on `scanned`; each sent to `api/scans/file` with `{ instrument: reader.instrument, experiment, scanned, target, date, scan, kind, original: file.id }`. Progress in the button (`Preparing… 2 of 5`), toast at the end, then the page reloads its detail.
- No experiment on the file: the button is not offered (`Prepare needs the file to be in an experiment.` as its title on a disabled button).

- [ ] **Test:** `e2e: a native PlantEye .ply is prepared once: views per plant pointing at the original, then Open 3D view` — route the file's node-detail, `api/scans/content` (a tiny PlantEye PLY with two `unit_id`s from `ply()` in `test/fixtures/scan-fixtures.ts`, as `test/scan-math.test.ts` does), `api/scans/targets` (block with two plants), `api/scans/prepared` (false, then true), and record `api/scans/file` calls. Assert 4 calls (2 plants × view + top) all with `original=<file id>` and `scanned=<block>`, and the button then reads `Open 3D view`. Second case: a PLY without `unit_id` → the toast text, no `api/scans/file` call.
- [ ] **Implement.**
- [ ] **Run** by name → pass; `git diff --stat`. Commit.

### Task 7: Live check on phis-test, docs, full suite

**Files:** `docs/superpowers/graph-explorer-a-z.md` (Data files row → ✔ with date), spec status line.

- [ ] Verify the target is phis-test (`PHIS_HOST` = `http://20.23.34.101`). Upload one throwaway native file set with the API: one PlantEye `.ply` copied from an existing scan on a ZZ block in a ZZ experiment, plus a `.jpg` and an `.xlsx`, under a ZZ provenance. Walk it in the real page with Playwright: Browse group and rows, file page, "Other files", Prepare, the scan in the experiment's 3D scans and on a plant, Download the original byte-identical. Then delete **only the URIs created** (copies first, then the natives, then the ZZ provenance/experiment), and confirm none remain.
- [ ] Update the roadmap row and the spec's status line.
- [ ] Run the whole suite once: `npm test` → all pass (record the counts). Commit and push the branch.
