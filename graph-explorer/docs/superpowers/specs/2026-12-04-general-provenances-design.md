# General provenances in the import

Status: design approved 2026-12-04. One open question (below), tested on phis-test before planning.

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
| Who ran the import | each value, if PHIS accepts a person there (to test); otherwise the import's annotation |

- The review step preselects the matching general provenance. A new one can still be created; it is meant for a
  change in method, not a new date or site.
- Provenance page: "delete its values" is only offered per experiment, with a count shown first.
- Experiment delete: keeps provenances the portal did not create for that import.
- The two deletion changes ship before or together with the import change.

## Open question

Values written with `POST /core/data` (what the portal does) get no `batchUri`; CSV-imported values do, and
`DELETE /core/data` accepts `batch_uri`. Test with throwaway data: can the portal write through PHIS's CSV
import and delete exactly one batch? If not, undo is per experiment, and that is confirmed with the owner before
building.

## Approaches

| Approach | Trade-off | Chosen |
|---|---|---|
| General provenance, specifics per value | single-import undo needs another handle | yes |
| One per import (today) | easy undo; the shared list fills with near-identical entries | no |
| One per institution and instrument | repeats what devices and experiment already say | no |

## Left to the builder

How the review step matches a file to a general provenance, and how the portal marks the provenances it created.
