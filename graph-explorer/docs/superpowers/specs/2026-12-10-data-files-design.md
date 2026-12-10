# Every data file in the portal

Status: approved and built 2026-12-10 on `graph-explorer/data-files`; checked live on phis-test with throwaway files (removed). Not merged.

## Why

PHIS is the ground truth. A file put into PHIS any other way (PHIS's own pages, a script, another tool) is as much part
of the platform as one the portal imported, so the portal must show it. Today it does not:

- The portal shows only files it stored itself (`PlantEye_RawScans` provenance plus its own `metadata` labels).
- Browse > Data files stops at the first 500 of 2,725 files on phis-test, and the rows are indistinguishable
  (`1_20251230T114309.png`, `.view`, `.png`, ...).
- Clicking a file in Browse ends in "not found": the portal has no page for a data file.

The owner asked for native TraitFinder `.ply` files to be "as close as possible to the portal uploads".

## Goals

1. Every data file PHIS holds can be reached and opened in the portal.
2. A data file has its own page that lists its links (object or experiment, experiment, provenance).
3. Object and experiment pages list the files PHIS has there that the portal's 3D scans and photos do not already show.
4. Browse > Data files lists every file, grouped by experiment.
5. A native PlantEye `.ply` can be prepared once, after which it behaves like an imported scan: in the experiment's
   3D scans list and on each plant's page, with the same fast view and top picture.

## Non-goals

- Data files in the graph. The graph shows GraphDB; files (like provenances and values) live in MongoDB. Owner's
  decision 2026-12-10.
- Lifting the 500 cap on the other Browse lists (objects, germplasm, persons). Same problem, separate step.
- Readers for other scanners' `.ply` files. PlantEye only; a new scanner gets its own reader, as imports do.
- Deleting files from these new lists.

## Anti-goals

- Changing or deleting a file the portal did not make. The native original stays exactly as it is in PHIS.
- Two PHIS records for one stored file (deleting a data file also deletes the stored bytes, so the other record would
  break).

## Approaches

| Question | Considered | Chosen |
|---|---|---|
| Files in the graph | each file a node / one "N files" node per object / out of the graph | out of the graph (GraphDB only) |
| Browse > Data files | flat list with object and experiment on each row / grouped by experiment | grouped by experiment (my call; owner had no preference). An experiment's files load only when it is opened, so the page start stays light |
| 3D for a native `.ply` | view on the fly, no writes / prepare once: make the portal's copies | prepare once (owner: as close as possible to portal uploads) |
| Making a native original look like a portal one | relabel it in place / a second PHIS record on the same stored file / leave it and let the copies point at it | leave it; copies point at it. PHIS has no update for a data file, and a second record shares the bytes (see anti-goals) |

## Design

### 1. The data file page

Opened from Browse and from the files lists. Same layout as other pages:

- kicker `data file · <type>`, name = file name, Open in PHIS link, **View** (images, full screen like photos) or
  **Download** (everything else, byte for byte).
- facts: date, kind (by extension), stored by (`the portal` when its provenance and labels say so, else
  `uploaded in PHIS`).
- links, each a chip that opens its page: About (the target: object or experiment), Experiment, Provenance.
- extra details: the file's `metadata` as key/value.
- for a native PlantEye `.ply`: a **Prepare 3D view** button (section 4); once prepared, an **Open 3D view** button.

### 2. "Other files in PHIS" on object and experiment pages

- Object page: inside the box of the chosen experiment, between the object's links and Measurements (mockup
  2026-12-10). Experiment page: under 3D scans.
- Lists every file with that target (object page) or in that experiment (experiment page) that the 3D scans and photos
  blocks do not already show. A prepared native original is shown by 3D scans, so it leaves this list.
- Row: picture for images, name, object (experiment page only), date, View or Download; the row opens the file's
  page. Find box and count past 6 rows. Left out when empty.

### 3. Browse > Data files

- One row per experiment, with its file count (`GET /core/datafiles/count?experiments=`); one more row, "Not in an
  experiment", for files with no experiment.
- Opening one loads all its files (no 500 cap), each row with name and object. Search does not cover data files (it never
  did); a file is reached through its experiment.
- PHIS gives no file size, so size is shown nowhere (the mockups had it).

### 4. Preparing a native PlantEye `.ply`

- Offered when the file is a `.ply`, not under the portal's raw provenance, and its header is a PlantEye scan (the
  existing `parsePly` check: binary little-endian with colour, NDVI and `unit_id`).
- The browser downloads the original from PHIS, splits it by `unit_id`, and matches units to the plants that are part of
  the file's target, the same way an import does (`partsOf`). No plants: one view on the target itself.
- It stores the same copies an import stores (viewing copy and top picture per plant), under the portal's raw
  provenance, with the same labels. `scanned` = the file's target, `scan` = from the file name when it follows
  `<block>_<date>T<time>_full.ply`, else from the file's PHIS date. One new label: `original` = the native file's uri.
- The scans lists use `original` to find the original, so the scan reads exactly like an imported one.
- Removing that scan in the portal removes the copies only, never the native original.
- Preparing twice is refused (the copies exist already).

## Left to the builder

- Where the file list endpoints live and how they page.
- How the scans code finds originals through `original` without slowing the scans lists.
- Whether experiment delete's "also delete the data files" counts native files (today it deletes the portal's files;
  keep that unless it turns out to miss native ones that block the delete).
- Tests: the file page, both lists, the Browse grouping, and one prepare on a throwaway native upload on phis-test
  (delete only the URIs created).

## Change after the first look (owner, 2026-12-10)

An experiment under Browse > Data files listed every file of its scans (an original, a 3D copy and a picture per plant), which read as noise. Now its 3D scans are a grid of pictures in the detail pane: scanned objects down the side, scan days across (newest first), each cell holding every plant's top-down picture; a picture opens that plant on that scan. The list keeps only the experiment's other files and photos. Chosen from four ideas (grid, gallery by day, growth slider, no scans in Browse) after a mockup on test 6.
