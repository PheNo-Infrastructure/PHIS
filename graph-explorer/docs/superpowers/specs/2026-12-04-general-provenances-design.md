# General provenances in the import

Status: design approved 2026-12-04. Undo by batch tested and works; one point to settle before planning.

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

## Undo of one import (tested on phis-test 2026-12-04, throwaway data)

- `POST /core/data/import` (CSV) gives every import its own `batchUri` and records the device columns per value.
- `DELETE /core/data?experiment=&provenance=&batch_uri=` removed exactly that batch (2 of 5 values); the other
  CSV batch and a JSON-written value stayed.
- `POST /core/data` (JSON) accepts an account as a per-value agent. A person URI is refused: agents must be a
  Device or an Account.
- The import answers 200 also when it carries a report of errors: read `dataErrors`, not only the status.
- Each CSV import leaves a document (a zip of the CSV). Deleting the values or the batch history does not remove
  it; undo has to delete it too. Deleting the batch history after `DELETE ... batch_uri` answered 500 once and
  200 once.

## To settle before planning

The portal writes per-value `metadata` (the PlantEye `sensor`) through the JSON route. Whether the CSV route can
carry it, or an account as agent, is not tested.

## Approaches

| Approach | Trade-off | Chosen |
|---|---|---|
| General provenance, specifics per value | single-import undo needs another handle | yes |
| One per import (today) | easy undo; the shared list fills with near-identical entries | no |
| One per institution and instrument | repeats what devices and experiment already say | no |

## Left to the builder

How the review step matches a file to a general provenance, and how the portal marks the provenances it created.
