# General provenances in the import

Status: built on `graph-explorer/general-provenance` and verified on phis-test 2026-12-04 (throwaway ZZ data, all removed,
counts back to before): import under a general provenance with a listed device, counts per batch, second scan date, undo
of one import, repeats write nothing, two sensors on two devices, Oslo offsets across the DST change, experiment delete
keeps the provenance. Found and fixed live: PHIS drops the batch history with a `batch_uri` delete, so undo now reads the
stored file first. Not merged; merging to `main` deploys and is the owner's call.

## Why

Several instruments at several institutions write into one PHIS. The portal creates a new provenance for every
import, which fills the shared list with near-identical entries. PHIS already holds general PlantEye provenances,
one per processing level. The import should build on those.

## Goals

- One provenance per instrument family and processing level, shared by all institutions
  (for a HortControl export: `PlantEye_Parameters`).
- What differs between runs is recorded elsewhere, not in a new provenance.
- No action in the portal can remove data or a provenance belonging to another import's experiment or institution.

## Non-goals

- Migrating existing data or provenances.
- Rights per institution on provenances (PHIS has no such field).

## Design

| Fact | Where it goes |
|---|---|
| How the numbers were produced | the shared provenance |
| Scanner and software version | each value's `prov_was_associated_with`, as devices |
| Institution and trial | each value's `experiments` |
| Who ran the import | the import's annotation |

- The review step preselects the matching general provenance. A new one can still be created; it is meant for a
  change in method, not a new date or site.
- Provenance page: "delete its values" is only offered per experiment, with a count shown first.
- Experiment delete: keeps provenances the portal did not create for that import.
- The two deletion changes ship before or together with the import change.

## Undo of one import (tested on phis-test 2026-12-04, throwaway data)

- `POST /core/data/import` (CSV) gives every import its own `batchUri` and records the device columns per value.
- `DELETE /core/data?experiment=&provenance=&batch_uri=` removed exactly that batch (2 of 5 values); the other
  CSV batch and a JSON-written value stayed.
- `POST /core/data` (JSON) accepts an account as a per-value agent. A person URI is refused: agents must be a
  Device or an Account.
- The import answers 200 also when it carries a report of errors: read `dataErrors`, not only the status.
- Each CSV import leaves a document (a zip of the CSV). Deleting the values or the batch history does not remove
  it; undo has to delete it too. Deleting the batch history after `DELETE ... batch_uri` answered 500 once and
  200 once; on 2026-12-04 the `DELETE ... batch_uri` itself removed the history (then 404), so the document's uri
  must be read before the values are deleted.

## What CSV import cannot carry (upstream 1.5.9 source, and validation on phis-test)

- Its fixed columns are experiment, target, scientific_object, date, device, raw_data, object_annotation and
  prov_used; every other column must be a variable URI. `metadata`, `sensor` and `operator` columns are refused.
- Agents on a value come only from devices. So "who ran the import" goes in the import annotation.
- Per-value `metadata.sensor` cannot be kept. The portal writes it today and nothing in the portal reads it.

## The PlantEye sensor (decided 2026-12-04)

One sensor in the file: noted in the import annotation. Several: the review step asks which device each one is,
and it is recorded per value as a device.

## What PHIS itself says

The 1.5.9 user guide (`user-guide/provenances_data.md`) prescribes neither general nor specific; it asks to keep
what explains the data and shows software and devices as agents. The OpenSILEX workshop examples
(`reference/opensilex-official-patterns/provenance-patterns.py`) use reusable ones, one per software version.
Open, not blocking: what sensor `A` means on a DualScan; whether a new HortControl version needs a new provenance.

## Approaches

| Approach | Trade-off | Chosen |
|---|---|---|
| General provenance, specifics per value | single-import undo needs another handle | yes |
| One per import (today) | easy undo; the shared list fills with near-identical entries | no |
| One per institution and instrument | repeats what devices and experiment already say | no |

## Left to the builder

How the review step matches a file to a general provenance, and how the portal marks the provenances it created.
