# Raw 3D scans in PHIS and the portal

Status: design, awaiting approval.

## Why

PlantEye scans (PLY point clouds) are raw data: later methods may get more out of them, so they must be kept. They
should live in PHIS and be easy to look at.

## Goals

- Upload a TraitFinder scan archive (`.tar.gz` of PLY files) into an existing experiment.
- Look at a block's scans in 3D in the portal and step through the dates.
- Show a 2D picture of each scan in PHIS itself.

## Non-goals

- A 3D viewer inside PHIS, or any PHIS patch.
- Measuring, segmenting or processing point clouds.
- Files of 100 MiB or more (PHIS refuses them; raising that limit is a separate OpenSILEX patch).
- Creating experiments or blocks from scans.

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

Three data files, all with target = the block, date = scan time, the experiment and one general provenance.

| File | Type | Content |
|---|---|---|
| original | `vocabulary:Datafile` | the PLY, byte for byte; sha256 in `metadata` |
| viewing copy | `vocabulary:Datafile` | 16 bytes a point: x, y, z (float32, centred), r, g, b, NDVI (bytes) |
| top view | PHIS's image type | PNG from above, highest point per pixel, long side 1200 px |

`metadata` says which of the three a file is and which scan it belongs to. Colours in the copy and picture are
brightened (gamma 0.5), because the camera values are nearly black; the original is untouched. No new ontology class.

### Upload (portal, on the Import page)

1. Pick the experiment and the archive.
2. The browser unpacks it, checks each file against `sha256.txt` and lists: file, matched block, scan time, status.
   The leading number matches the block named "Block <n>"; an unmatched file can be assigned by hand.
3. Confirm. The browser makes the viewing copy and picture and sends one scan at a time, with progress.

- A scan already stored (same block and time) is skipped, so running it again finishes an interrupted upload.
- A file of 100 MiB or more, or with a wrong checksum, is listed and left out. The rest go through.
- The work happens in the browser, so the server never holds the whole archive.
- Raise the request limit on both portal ingresses to cover one 100 MiB file.

### Viewing (portal, the block's page)

3D view (drag, scroll, colour or NDVI), a date slider, and "Download original". It loads the viewing copy of the
selected date only. Plain WebGL, no library. From PHIS, the existing "Data portal" button already opens the same block.

### Deleting

- The block page can remove one scan (its three files), after a confirmation.
- Experiment delete counts scans in its preview. With scans present it refuses, before writing anything, unless a
  separate "also delete the N raw scans" box is ticked.
- Without this, today's experiment delete would remove the measured values and then stop at the blocks.

## Done when

- On phis-test, the sample archive uploads and a second run uploads nothing.
- A downloaded original has the same sha256 as the file in the archive.
- PHIS's "display image" shows the top view of a scan.
- The block page shows the largest scan and switches date.
- Experiment delete refuses with scans, and removes everything with the box ticked.

## Left to the builder

- Which existing general provenance to preselect (create one for PlantEye raw scans if none fits).
- Viewer layout and point size.
- How the three files are named.

## Not covered here

Total data volume and where it should live long-term wait for the data management plan.
