# Raw 3D scans in PHIS and the portal

Status: built on `graph-explorer/raw-scans` and checked on phis-test 2026-12-08 (throwaway ZZ data, removed). Not merged,
not deployed.

## Why

PlantEye scans (PLY point clouds) are raw data: later methods may get more out of them, so they must be kept. They
should live in PHIS and be easy to look at.

## Goals

- Upload a TraitFinder scan archive (`.tar.gz` of PLY files) into an existing experiment.
- Look at a block's scans in 3D in the portal and step through the dates.
- Show a 2D picture of each scan in PHIS itself.

## Non-goals

- A 3D viewer inside PHIS, or any PHIS patch in this step.
- Measuring, segmenting or processing point clouds. Splitting by the scanner's own `unit_id` is not segmentation.
- Files of 100 MiB or more. PHIS refuses them; raising that limit is the next step, a separate OpenSILEX patch.
- Creating experiments or objects from scans.

## Anti-goals

- A stored original that differs from the file the scanner wrote.
- A scan disappearing as a side effect of another action.

## Approaches

| Approach | Trade-off | Chosen |
|---|---|---|
| Top-view picture in PHIS, 3D in the portal | no PHIS changes; 3D is one click away from PHIS | yes |
| Also a "View in 3D" button in PHIS | a patch to carry through every upgrade | no |
| 3D viewer inside PHIS | larger patch, duplicates the portal | no |

## Constraints and facts (OpenSILEX 1.5.9)

- Sample set: 50 PLY, 0.7-75 MB, 10k-1.2M points, binary little-endian, z is up. One file is one scan of one block.
- File name `<block>_<YYYYMMDD>T<HHMMSS>_full.ply`, time in UTC. A `sha256.txt` comes with the files.
- A 73 MB PLY uploaded to `POST /core/datafiles` with a block as target was found by block and by experiment and
  downloaded identical.
- The web UI shows a picture for data files of an image type. It has no 3D viewer, and the source shows no download
  button for other files.
- The portal's ingresses allow 60 MB per request; the portal pod has 512 MiB.
- PHIS refuses to delete a scientific object, or take it out of an experiment, while data files point at it.
- A provenance cannot be deleted while data files use it.
- Deleting a data file also deletes the stored file.

## Design

### What PHIS stores, per scan

| File | Target | Type | Content |
|---|---|---|---|
| original | the object that was scanned | `vocabulary:Datafile` | the PLY, byte for byte; sha256 in `metadata` |
| viewing copy | each plant, or the scanned object | `vocabulary:Datafile` | 16 bytes a point: x, y, z (float32, centred), r, g, b, NDVI (bytes) |
| top view | same as the viewing copy | PHIS's image type | PNG from above, highest point per pixel, long side 1200 px |

All carry the scan time, the experiment, one general provenance, and `metadata` saying which of the three they are and
which scan they belong to. Colours in the copy and picture are brightened (gamma 0.5); the original is untouched. No new
ontology class.

A scan is split by plant only when the `unit_id` values in the file pair one to one with the plants of the scanned
object (ascending `unit_id` = ascending column; seen to hold in one trial, 49 of 50 scans). Otherwise the copy and
picture go on the scanned object.

### Keeping the layout replaceable

- One module holds the layout rule (file name -> scanned object, `unit_id` -> plant). Storage and viewer know nothing
  about blocks and work for any object type.
- The preview suggests an object per file and the user can change it.
- Originals are never altered, so copies and pictures can be remade from them.

### Upload (portal, on the Import page)

Changed 2026-12-08 (owner): no separate upload. The scans are part of the normal import: the instrument's ZIP is
dropped as usual, the browser keeps its `.tar.gz` and sends the rest to the server, the review shows the scans, and
they upload after the import to the blocks and plants it made (a picker appears only for a block it cannot match). A bare
`.tar.gz` on the same drop zone asks for the experiment. The steps below describe that second case.

1. Pick the experiment and the archive.
2. The browser unpacks it, checks each file against `sha256.txt` and lists: file, suggested object, plants found, scan
   time, status. The top views are shown before confirming, so a wrong pairing is visible.
3. Confirm. The browser sends one scan at a time, with progress.

- A file already stored (same target, time and kind) is skipped, so running it again finishes an interrupted upload.
- A file of 100 MiB or more, or with a wrong checksum, is listed and left out. The rest go through.
- The work happens in the browser, so the server never holds the whole archive.
- Raise the request limit on both portal ingresses to cover one 100 MiB file.

### Viewing (portal, the object's page)

3D view (drag, scroll, colour or NDVI), a button per scan date (inside the experiment’s box: only that experiment’s scans), and "Download original" where the object has one. It loads the
viewing copy of the selected date only. Plain WebGL, no library. From PHIS, the existing "Data portal" button already
opens the same object.

### Deleting

- The object page can remove one scan (all its files), after a confirmation.
- Experiment delete counts scans in its preview. With scans present it refuses, before writing anything, unless a
  separate "also delete the N raw scans" box is ticked.
- Without this, today's experiment delete would remove the measured values and then stop at the blocks.

## Done when

- On phis-test, the sample archive uploads and a second run uploads nothing.
- A downloaded original has the same sha256 as the file in the archive.
- PHIS's "display image" shows a plant's top view.
- A plant's page shows its own 3D view and switches date; the block's page offers the original.
- Experiment delete refuses with scans, and removes everything with the box ticked.

## Left to the builder

- Which existing general provenance to preselect (create one for PlantEye raw scans if none fits).
- Viewer layout and point size.
- How the three files are named.

## Not covered here

Total data volume and where it should live long-term wait for the data management plan.

## Raw files for any instrument (added 2026-12-08, owner)

TraitFinder and Boxeed share one system; a new instrument adds files under `src/import/instruments/`.

| Piece | Where | Does |
|---|---|---|
| Plugin | `instruments/<key>.ts` | names the raw provenance (`rawProvenance`); lists small raw files in `TrialData.rawFiles` |
| Browser reader (large 3D scans only) | `instruments/<key>.raw.js` | the scanner's file format and which object each file is of |
| Storage | `src/raw-files.ts` | the only code that lists and stores raw files |
| New or already there | `src/import/raw.ts` | same object, file name and time = skipped |
| Shared browser code | `src/raw/archive.js`, `src/raw/pointcloud.js`, `src/raw-ui.js` | archives, point clouds, upload, viewer, photos |

Limits: raw files that come in the upload are held in memory, 100 MB in all (about 5,000 Boxeed photos). The browser path
draws point clouds only. Boxeed's per-photo measurements are not imported; the values are its per-seed averages.
