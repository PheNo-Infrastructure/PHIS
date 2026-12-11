# Graph Explorer — the A–Z workflow (living roadmap)

**Purpose (user, 2026-10-07):** find everything, from A to Z, that PHIS allows us to implement in the app — above all
*what can be linked* — so researchers never need PHIS's own screens. Today's session covered a lot; this file is the memory
of what is done, what is not, what we learned, and the order to continue. Keep it current: update the status table when
something ships, and rerun the generator when PHIS is upgraded.

- Facts about PHIS (every endpoint, every linkable DTO field): **`phis-api-inventory.md`**, generated — do not edit by hand.
  Refresh: `cd graph-explorer && node --experimental-strip-types --env-file=.env scripts/phis-inventory.ts`
- Design and status of the app as a whole: `specs/2026-09-21-graph-explorer-unified-design.md`.
- Other next steps (chart grid etc.): `graph-explorer-next.md`.

## Rules every A–Z item follows (so new work looks like the old)
1. **Probe first, on a throwaway** (names starting `ZZ`), on phis-test only; write the finding in the "Probed facts" list below.
2. **Same pattern as the neighbours:** `NODE_TYPES` entry (`src/node-types.ts`) for page/rename/delete/links, `CREATABLE`
   (`src/creation.js`) for "+ New", selection-first linking through `/api/link` (+ `/api/unlink`), plain-words buttons,
   a blocked action says the way forward (no dead ends), nothing destructive without its own confirm.
3. **Never default a choice that matters** (a role, a profile): the user picks, one button per option.
4. Tests: backend (stubbed PHIS) + e2e (mocked routes) + one live run on phis-test, cleaned up afterwards.
5. Update this file, the spec's status paragraph, and the project memory.

## Status by area (✔ built · ◐ partial · ✖ not built · ⛔ blocked by PHIS)

| Area (PHIS tag) | Status | Notes |
|---|---|---|
| Organizations, facilities, sites, projects, experiments | ✔ | create/rename/delete/links; visibility (is_public) on experiments |
| Scientific objects (+ per-experiment labels, parts, germplasm, factor levels) | ✔ | **Import: places and reuse (2026-11-10, graph-spike):** PHIS keeps one object (one uri) with a copy per experiment (name, parent, germplasm, levels live on the copy; probed: same uri, own name, values split per experiment, two parents on one copy make the read fail with a 500). Where something stands is a **Move** of the object to a facility with the position as text (probed: an object can be a Move target; PHIS then adds `isHosted` to the object). So the TraitFinder import no longer makes the custom `Block` class or `positionInBlock`: blocks are PHIS Plots, a unit is a **SubPlot** (PHIS's own Plot > SubPlot > Plant; a unit is a position, not a plant), each object gets a Move to the facility the picked device stands in (its newest move), position text "Block 1, column 3". An object already in PHIS with the same type, name, facility and position text is REUSED (joins the new experiment under its own uri; exactly one match, several = new + warning; checkbox in the review to make new ones; the page re-plans when the device changes). Filling an existing experiment gives its never-moved objects their place too (an object with any move is left alone). The object page has a read-only **Stands in** group (newest Move: "HOLT_PT_G · Block 1, column 3"), and each experiment box has **Make a plant here** (`POST /api/make-plant`: a new Plant in ONE experiment, part of the position there; the position keeps its values, germplasm and levels so charts do not change). Live test on phis-test: second import reused all 3 objects, a fill recorded places, make-plant made a child in one experiment only. Cleanup order on PHIS: children before parents (a parent with a child is refused), experiment uris use underscores (`zz_reuse_a`). **Confirmed by the owner 2026-11-10:** (1) names stay what the file gives (B1-C1; PHIS has no naming rule, and renaming would break a fill into existing experiments, which matches by name); a real plant gets the name its maker types. (2) Following one plant across experiments needs no new button: link it into the other experiment, then set its parent there (both existing routes; proven live: one URI under B1-C1 in A and under B1-C2 in B). (3) Old `Block`/`positionInBlock` data is NOT migrated (it still reads; migrating would rewrite records of a production copy; new imports do not mix with it). |
| Factors and levels | ✔ 2026-11-09 | create with levels, rename, delete. **Shared factors (2026-11-09):** PHIS lets one factor serve several experiments (made in one, linked into others through the experiment's `factors`; probed on phis-test). Link/unlink experiment↔factor from either side, pick an existing factor in Set up; an experiment's factors are read from its own `factors` field too (`/experiments/{id}/factors` lists only the ones made there). Deleting an experiment that only shares a factor unlinks it first (PHIS would delete the factor from every experiment); a factor made here that others use blocks the delete, and a shared factor refuses its own delete, both with the way forward. A level of a shared factor can be set on objects in any experiment holding the factor (asked which when an object is in several; offered every holder when in none), a level's page lists all of them, and **+ New factor** with several experiments selected makes one factor and links it into the rest. **Open:** **Several levels of one factor on an object (2026-11-10):** the app's own "one level per factor" rule is gone, as PHIS allows it: setting a level adds it, and the toast says when the object also holds another level of that factor (unlink it to replace). **Factor reuse and units (2026-11-10):** a factor's unit is a pseudo-link (the unit's uri in the factor's `exact_match`; probed): shown on the factor page, linkable from a factor and a unit, listed on the unit page. The import reuses a factor already in PHIS (exactly one of that name by default, said in the review; several or none = the user picks in the review's factor chooser, which lists PHIS's factors with unit and levels, or makes a new one with an optional unit); with a unit the levels are read as numbers ("15C" -> 15, shown "15C → 15"), new levels are added to the shared factor. Browse lists Entities, Characteristics, Methods and Units (read-only). **Swapping a factor (2026-11-10):** linking a factor into an experiment that already has one of the same name asks first, then every plant takes the same-named level of the new factor and the old one is deleted; refused (nothing written) when a level has no match or the old factor is used by another experiment. **Open:** |
| Germplasm | ✔ | species/variety/accession; `isPublic` set at creation |
| Variables | ◐ | create/rename/delete (name only; unit/parts never editable — PHIS would relabel values silently). Parts (entity, characteristic, method, unit) are read-only; **create parts, entity_of_interest, trait, species, match fields: ✖** |
| Variable groups (`VariablesGroup`) | ✔ 2026-10-08 | Data > Variable groups: create (alone or from selected variables), rename, delete (variables stay), link/unlink variables; a variable's page lists its groups. Facilities link to groups (facility `variableGroups`, either side; a group lists its facilities). Facility `locations` still ✖ (geo data, address-duplication bug risk) |
| Germplasm groups (`GermplasmGroup`) | ✔ 2026-10-08 | Trials > Germplasm groups: same as variable groups; a germplasm's page lists its groups |
| Data (measured values) | ◐ | import + read (tables, charts); no manual add/edit/delete of single values; confidence, raw data ✖ |
| **Import** (TraitFinder) | ✔ 2026-10-08 | review step now also offers: "Measured with" (device, pre-matched from the file's sensor name and said so), "Run by" (person, never guessed), who sees a NEW experiment (public by default, or private, or one group), and a ticked "keep a note of this import" (files, what was written, left out, warnings; on the experiment and the provenance). Tested with the real export (PBar1x4, already in phis-test: plan shows nothing to write). Not yet: variable group / germplasm group per import, facility and supervisor, undo an import **2026-10-20/21 rework for the RAW HortControl export** (one CSV, `unit` = block:column:row; the old manifest format is gone): Block class + column-in-block, treatment factor on plants, histogram bins as variables grouped per index, sensor kept on each value, the review can add a species, the dialog takes a dropped ZIP or CSV; spec `specs/2026-10-20-traitfinder-hortcontrol-import-design.md`. Distribution charts (stacked bars per scan / per plant) in the experiment chart grid. **2026-12-04 general provenances** (spec `graph-explorer/docs/superpowers/specs/2026-12-04-general-provenances-design.md`): values go under one shared provenance per instrument (`PlantEye_Parameters`, preselected; a new one can be named) through PHIS's CSV import, one batch per file of up to 10,000 rows; scanner devices are on each value, institution/trial via the value's experiment, who ran it and a single sensor in the import's note; two or more sensors each get a device in the review; times carry the Europe/Oslo offset. Verified on phis-test (throwaway ZZ data, all removed, counts back to before): 250-row file with a listed device -> 500 values, count by batch_uri = 500; values carry the experiment; second scan date into the same experiment; re-importing a file or a two-sensor file writes nothing; offsets +02:00/+01:00 across the DST change. |
| **Delete an experiment with everything in it** | ✔ 2026-10-08 | found by the user: a trial with values couldn't be deleted (each plant refused). Experiment page > Delete > "Delete it and everything in it…": counted preview (objects, trays, values, factors, provenances, notes), the experiment's NAME must be typed, then values (per variable), empty provenances, plants then trays (an object also in another experiment only leaves this one), factors, notes tidied, the experiment. Streams progress; stops and names what refused; running again finishes. Plain Delete still never removes values (decision 2026-10-05). Tested on a throwaway import (3.9 s for 10 objects/336 values), real PBar1x4 untouched |
| Provenances | ✔ | page, rename, delete (blocked while values; "delete its values" separately). **prov_agent done 2026-10-08**: link/unlink the devices ("Made with") and people ("Made by") that made the data (several, kept on rename); notes can be about a provenance. Provenances are still only created by the import, which now names its device and person (see Import). **2026-12-04**: a provenance's page lists its values per experiment and per import (PHIS batch), each with a count; "Delete these values" (one experiment) and "Undo this import" (one batch) ask with the count first and refuse if it changed. Undo removes that import's values, its stored CSV copy and its history; the other imports stay (verified on phis-test). Experiment delete keeps general provenances; it still leaves the stored CSV copies of its imports in PHIS. |
| Data files | ✔ 2026-12-10 | **Built on `graph-explorer/data-files`, not merged:** a page per file, "Other files in PHIS" on object and experiment pages, Browse grouped by experiment, prepare native PlantEye `.ply` for 3D (`specs/2026-12-10-data-files-design.md`) |
| Documents | ✖ | none in PHIS; empty-state says so |
| Annotations (comments on anything: `targets`, `motivation`) | ✔ 2026-10-08 | "Notes" under Data: create from selected experiments/projects/organizations/sites/facilities/devices/variables/scientific objects/germplasm/variable groups (text + a kind PHIS lists, never defaulted), edit text, add/remove targets, delete; a target's page lists its notes. Targets also include provenances, events and persons (2026-10-08) |
| Events (non-move: e.g. watering, observation) | ✔ 2026-10-08 | create from selected scientific objects/devices/facilities (kind from PHIS, a day, what happened), add/remove targets, delete; moves stay read-only (made by moving a device). Edit the description: ✔ (rename); edit date/kind: ✖; start/end ranges: ✖ (instants only) |
| Areas, positions, locations (maps, plots in a greenhouse) | ◐ 2026-10-08 | **Positions done for devices**: moving a device asks an optional "where in it" (stored as the move's `text`); the device page, its history and the move page show it; a new position in the same facility is a new move. **Areas deferred (user chose positions only)**: they are GeoJSON shapes with no list endpoint and none on phis-test, so they need a map. Not done: x/y/z coordinates, positions of scientific objects, facility `locations` |
| Devices | ✔ | create/rename/delete, move to a facility on a date, **person in charge (set/replace/clear)** |
| Persons | ✔ | **separate from accounts** (see facts). Create (alone or for an account), rename, link into experiments/projects in a role, link to an account (once). No delete in PHIS |
| Accounts | ◐ | **deferred: user unsure accounts/passwords belong in the portal (2026-10-08), revisit once real login is decided.** Read-only page. **Create/enable/disable/admin/password/language: ✖**; invite a researcher by email (`/security/invite`): ✖ |
| **Groups** (membership + sharing) | ✔ 2026-10-07 | create/rename/delete (confirm says who loses access), add accounts with a chosen profile, remove them, share experiments/organizations/sites/germplasm with a group (and unshare). See "Priority 1" for what is left |
| **Profiles** (credentials) | ✔ 2026-10-07 | tick-box rights editor (24 areas × see/change/delete, presets, copy from another profile, caution on access-controlling areas, Save names who is affected); create (empty or from another profile), rename, delete blocked while a group uses it. See "Priority 2" |
| Favorites (per user) | ✖ | low value |
| Ontology (classes/properties/RDF types, `Ontology`, `Vue.js - Ontology extension`) | ✖ | 25+9 endpoints; would let users add device/object classes. Large |
| Species, Metrics, System, UriSearch | ✖ | read-only helpers |
| BRAPI, Faidare, Staple, Agroportal | — | external/standard APIs, not editing |
| The 2 Holt sites with an `address` | ⛔ | OpenSILEX bug: a PUT duplicates the location and breaks the whole Sites list |

## Priority 1 — Groups: membership and sharing (user asked 2026-10-07) — BUILT, notes kept for reference
What PHIS has (probed read-only, phis-test): two groups — *Researchers* (4 members, all with "Researcher profile") and *Users*
(admin, guest with "Default profile"). A group = name + description + `user_profiles`, a list of **(account, profile)** pairs
(`GroupDTO.user_profiles[]` = `{user_uri, profile_uri}`). Endpoints: `GET/POST/PUT /security/groups`, `GET/DELETE /security/groups/{uri}`.

To build (same selection-first pattern):
- **Create/rename/delete a group** (`+ New group`: name + description required).
- **Add accounts to a group with a profile**: select group + account(s) → one button per profile
  ("Add Thomas to Researchers as Researcher profile"); never default the profile. Unlink = remove the pair.
  Change a member's profile = remove + add (or PUT with the new pair).
- **Share things with a group** (`groups` field on **experiments, organizations, sites, germplasm**): select the thing + group →
  "Share Trial with Researchers"; unlink = stop sharing. This is how non-admin users see experiments (see the "visibility" notes).
- Group page: members with their profile, and what is shared with it (exists, read-only today).
- **Probed and built (2026-10-07):** a group's `user_profiles` is REPLACED as a whole by every update (leave it out and everyone is removed — the app always
  sends the full list); one account can hold two profiles in a group (two pairs); a group can be created without members; deleting a group is allowed while it
  has members/shared things and removes the sharing (confirm says so). Sharing = the `groups` field of experiments/organizations/sites/germplasm ("Shared with").
- Still open here: sharing from the account side (account page chips), "copy members from another group", showing a person's effective access (account → groups → profile → credentials).
- **Performance rule learned the hard way:** the group page must scan experiments/organizations/sites/germplasm (no server-side `groups` filter exists in PHIS).
  Doing that five times at once got phis-test's OpenSILEX pod OOMKilled (2 GiB limit). Scans are now one per page view, sequential, cached 4 s. Never fan out
  parallel full-record reads; check `kubectl get pods -n phis-test` after any new heavy page.

## Priority 2 — Profiles: credentials (user: "setting the credentials in PHIS is extremely tedious") — BUILT, notes kept for reference
What PHIS has: two profiles — *Default profile* (0 credentials) and *Researcher profile* (59). A profile = name + `credentials[]`
(strings like `account-access`). The catalogue `GET /security/credentials` returns 24 groups
(`{group_id, group_key_name, credentials:[{id, name}]}`, e.g. Accounts: `account-modification`, `account-access`).
Endpoints: `GET/POST/PUT /security/profiles`, `GET /security/profiles/all`, `GET/DELETE /security/profiles/{uri}`.

To build:
- **Profile page that shows credentials grouped by the catalogue**, in plain words (the catalogue names are keys like
  `credential.default.modification` → translate to "can edit" / "can view"; keep PHIS's ids visible on hover).
- **Edit credentials fast**: tick per group (all / view only / none), a search box, and **"copy from another profile"**
  (start a new profile from Researcher profile) — the tedious part today.
- **Create / rename / delete a profile** (delete blocked while a group uses it — probe the exact rule).
- **Show what a profile lets a person do** ("Researcher profile: can edit experiments, can view devices, …") and, on an
  account page, the effective rights through its groups.
- **Probed and built (2026-10-07):** create works without a uri (made from the name); an update REPLACES the whole `credentials` list and an empty list is accepted;
  PHIS accepts unknown right ids silently (the app only lets catalogue ids through, plus ones the profile already has — "dataverse-modification" is on Researcher but not in the catalogue);
  deleting a profile that groups use is allowed by PHIS and silently REMOVES those members from the groups — the app blocks it and explains. Rights are regular: `<area>-access|modification|delete`.
- **Security finding to raise with the user:** the *Researcher profile* holds ALL 59 rights, including changing profiles, groups, accounts and users — so every researcher can edit everyone's access
  (and delete them). The *Default profile* has none. The editor tags those four areas "controls access". A sensible next step is a narrower profile (e.g. "Contributor": see + change data areas, nothing under accounts/users/groups/profiles) made by copying Researcher and unticking — the user decides.
- Still open: show an account's effective rights (account → groups → profiles → rights); "which profile can do X" search.

## Priority 3 — Accounts (credentials of people) — DEFERRED 2026-10-08
User: "very unsure this should even be in the portal". Not built until login is decided; nothing below is started.
Create an account (email, password, admin, enable, language, linked person), enable/disable, admin flag, reset password,
`/security/invite` (invite a researcher by email — admin only), `/security/register` flow. Safety: the Guest account on
phis-test has `admin=true` (flagged, not acted on). Passwords never travel through this app's logs/pages — design this one with the user.

## Priority 4 — Collections and richer links
Variable groups, germplasm groups, facility `variableGroups` and `locations`, `entity_of_interest`/`trait`/`species` on variables,
creating variable parts, provenance `prov_agent`, annotations on anything, non-move events, areas/positions, manual data values.
Order by what researchers ask for; each is small once the pattern is known.

## Priority 5 — Import-time additions and "Replace germplasm" (user, 2026-10-29) — NOT STARTED
Two parallel features, both general (every instrument), neither blocks the other:
1. **Assign in the import review** (branch `graph-explorer/assign-edits`): select objects with the portal's selection rules, then set germplasm or a factor level on them (new edit `assign`, applied in `applyEdits`). Files like Boxeed carry neither; both stay optional, with a plain "No germplasm on N objects" notice (no promise of adding later until Set up is checked).
2. **Replace germplasm** (after an import): relink the objects of a placeholder germplasm to another record, then retire the placeholder. For vague germplasm that is set now and rewritten at the open-access release (Pheno annual meeting 2026-10-28). Relink first, delete last (REST delete leaves dangling `hasGermplasm`). Unverified: that measured values carry no germplasm field (check the data DTO), objects in several experiments, a germplasm rename through the API. Harder kinds (experiment, object, variable) wait until this has proved the pattern.

## Probed facts that shape the work (all on phis-test, 2026-10-07 unless dated)
- **Variable/germplasm groups (2026-10-08)**: `variables_group` holds `variables` (objects on GET, uris on POST/PUT); `germplasm_group` GET only says `germplasm_count` — members come from `GET .../{uri}/germplasm` (paged) and go back as `germplasm_list`. An update REPLACES the list in both. The germplasm-group list is a POST search (`/core/germplasm_group/search`, filters `name`, `germplasm`); variables groups filter by `variableUri`. Deleting a group leaves members alone.
- **Persons and accounts are separate records.** A signed-up (Feide) user has an **account only**; a person must be created for
  them (the app does it: select the account → + New person). 3 of 6 accounts on phis-test had no person.
- **Persons cannot be deleted** (no endpoint; DELETE answers 405). A person's **account link is set once**: leaving `account`
  out of a later update does not clear it; deleting the account does. (ZZ Ties is a leftover test person; GraphDB cleanup deferred, user: not important on test.)
- **Variables**: renaming keeps the uri; PHIS lets unit/entity change even with values stored (silently relabels) → never offered; delete refused while values exist.
- **Provenances**: rename keeps uri and values; delete refused while values exist; `DELETE /core/data?provenance=` removes exactly that provenance's values.
- **Devices**: `person_in_charge` is a single uri; set/replace by PUT, clear by leaving it out of the PUT.
- **Experiments'/projects' people are bare uri strings, one field per role** (`scientific_supervisors`, `technical_supervisors`;
  `coordinators`, `scientific_contacts`, `administrative_contacts`) — the user always picks the role.
- Names in PHIS lists are not unique keys (a repeated name gets a `/N` uri suffix); `POST /core/data` is all-or-nothing;
  OpenSILEX makes uris from names (see the spec's probe facts).

## Open questions for the user (before any PROD import / change)
- Variable naming, the Unitless unit, reusing PHIS's existing Height/NDVI characteristics.
- Guest account `admin=true` on phis-test (likely prod too).
- Rename the long PBar1x4 provenance (possible in the app now; ask first).
- Which profile should a newly created group member get by default? (App will not default — decide if it should.)

## Direction after 2026-10-08 (the user's verdict — read before building more)
The A–Z coverage is far along; the portal's *clarity* is not. In the user's words (2026-10-08):
- **Import is not part of the portal.** "I am missing the union of the import tool and the rest of the portal. The whole reason to rework the PHIS interface was so that importing would be more intuitive; now we have essentially just slapped the import process on top." Idea to explore: import as a first-class part (reachable from an experiment/facility/device page and the Data menu; each import an openable item — it is already a provenance + an annotation — with files, what it wrote, who ran it, who sees it, and Undo; the review built from the portal's own components).
- **UI rough spots** (screenshots): the blocked-delete banner collapses its text to one word per line while its buttons run off the panel's edge; the Selection pane buttons clip at that width; the selected title is a large bordered pill that dominates the card; long annotation chips are truncated with no way to read them; "Unlink/Delete" is unclear.
- **Intuition.** "I am fairly familiar with this UI, and still find a lot of friction" — a new user would find it impossible. Next step: stop adding features, run a first-click test with someone who has never seen it, then fix what fails.
Do this with the user (brainstorm first), before more A–Z items.



## 2026-11-11: the whole GraphDB in the graph

The graph now holds every kind GraphDB holds (MongoDB stays out) and the portal gaps found by that inventory are closed. Rule, numbers, how to re-read both databases, what is left: `docs/superpowers/specs/2026-11-11-whole-graphdb-in-the-graph.md`.

## 2026-11-13: items from the Pheno meeting notes (not started unless marked)
Source: the owner's meeting notes (management 9 Nov, data portal discussion 13 Nov with Thomas and Marius). Status of the graph work itself: branch `graph-explorer/graph-spike`, full suite green, not merged or deployed (the owner's call).

| Item | Source | State / next step |
|---|---|---|
| **Four access levels** (Public / PHIS / Organization / Private; Private default; optional publication date; public access through a guest account) | management 9 Nov | Design first: map onto groups (Priority 1) + `is_public` on experiments; decides login, guest and NIRD questions. Nothing built. |
| **More device information** (provenance device linking) | Thomas 13 Nov | Ask Thomas which fields; also raise with INRAe. Device page already shows type, moves, person in charge, provenances. |
| **Facility editing by URI edit or replace** | 13 Nov | Probe on a throwaway on phis-test first; the two Holt sites with an `address` stay blocked (location-duplication bug). |
| **Raw data to NIRD, URL linked into PHIS** | 13 Nov | Needs funding talk (Steinar) and file/document support (Data files and Documents are ✖ above). |
| **Treatment and genotype mapped to PHIS objects; Horten version metadata field** | 16 Oct | Factor/germplasm reuse is built (2026-11-10); the metadata field is open, ask where Thomas and Marius want it. |
| **Nomenclature, variable names** | 13 Nov | Thomas and Marius come back to us. |

## TODO: the experiment Overview (owner, 2026-12-10)

The owner finds the experiment page's Overview has become a bit overwhelming. Give it a second look (what belongs there, what can fold or move to a tab).

Status 2026-12-11 (branch overview-chart): the Overview opens on a chart ("At a glance") and, with no values, on the newest scan per level, an objects-only note or a Start in Set up button. Built; fact tiles and the "Start here" row are not.

Proposal (2026-12-10, mockup only, not built; waiting on the owner; mockup: `graph-explorer/docs/superpowers/mockups/2026-12-10-overview.html` and `.png`, the numbers in it are made up): four facts at the top (dates, plants and blocks, variables and values, scans with the last date), each a link to its tab; one "Start here" row of actions (Chart all objects, Choose variables, Show growth, Pick plants by <factor>); a factor's levels as a short list without the factor name repeated on each (now cut off); with more than one factor, one line each and the levels on the Factors tab; About stays folded. Nothing removed.

## TODO: the selection and raw files (owner, 2026-12-10: "like them all")

Build one at a time, each on its own short branch, in this order:

1. **Growth strip**: select plants, then Show growth: a row per plant with its top-down picture on every scan date; a click opens that 3D view.
2. **Selected files as items**: a file row ctrl-clicks into the selection; Download and Prepare 3D view apply to them.
3. **Download raw files**: select plants, blocks or experiments (optionally a date range) and get one zip of the original scans and pictures, by object and date. Owner chose a zip streamed by the portal (option A), with a warning above a set size and a hard cap.
4. **Compare in 3D**: 2 to 4 plants, or one plant on several dates, side by side, turning together.
5. **Remove scans in bulk**: last, with the strictest confirm (lists every scan and plant, the count is typed to go ahead); PHIS cannot restore them.

Built on graph-explorer/growth-strip (2026-12-10): the growth strip (1); a 3D timelapse of one plant (date slider, Play, arrow keys; dates lined up by turning about the vertical: PCA, then ICP onto the date before); the grid's click rules (block name and plant labels head each column; Ctrl+click picks a picture = that scan as a data_file, a label = the plant, a name = the block; a box picks pictures; a plain click on nothing pickable empties the selection). That covers most of (2) for scans.

Also built there (2026-12-10, owner's goal "implement everything that is left"), unmerged:
- (2) files: picked scans and file rows go into the selection; Show growth with only pictures picked shows only those dates.
- (3) Download: one stored zip streamed by the portal (`src/zip.ts`, `POST /api/scans/zip`): `<block>/<date> <scan>/` with each original and the picked plants' pictures, files under `Files/`; asks first past 20 scans; capped at 3.5 GB (`SCAN_ZIP_CAP`) and the zip format's file limit, the rest listed in NOT-INCLUDED.txt; one download at a time per account.
- (4) Compare in 3D: 2 to 4 picked pictures, full screen, one scale, turning together; one plant's dates are lined up.
- (5) Remove N scans…: lists every scan and plant, the count typed; a scan whose plants are all picked goes whole, else only the picked plants' copies.
- Variables in the timelapse: a Values button (remembered) shows the plant's values for the date on screen: the chosen variables, else the first 8.
- Growth strip: Same scale checkbox (real extent of each 3D copy, `GET /api/scans/extent`); the strip wraps to fill the window.
- Block names centred; a plain click that empties the selection no longer reloads the page.

## TODO: large lists (owner, 2026-12-10)

Every Browse list reads one PHIS page of 500 (`src/routes/list.ts`) and stops there: on phis-test Data files showed 500 of 2,725, and objects, germplasm and persons are capped the same way. Browse must show the full state of the platform: load further as you scroll (as the import's Inspect windows do) with a find box and a true count. Data files get this in the data-files work; the other lists are a separate step, not started.

Built on growth-strip (2026-12-10): every Browse list reads all PHIS pages (`allPages` in `src/routes/list.ts`, stops at 100,000 rows), the count is the true total, and the page draws 500 rows at a time with Show 500 more. Not built: load as you scroll, a find box per list (the top search covers names).
