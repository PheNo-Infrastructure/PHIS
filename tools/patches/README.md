# OpenSILEX Patches

Patches applied to OpenSILEX source during the GitHub Actions image build (`build-opensilex.yml`).

## PheNo theme (not a `.patch`)

`pheno-theme/` + `pheno-colors.sh`, wired in by `opensilex-build-step.docker`
before the Maven build. Palette and logo from the PheNo Design guidelines.

- `pheno-theme/` is copied to `opensilex-front/front/theme/pheno/` (default
  theme images first, PheNo logos on top). `pheno.yml` extends
  `opensilex-front#opensilex`; `_pheno.scss` holds the palette overrides.
  Theme config is **not** inherited, hence `iconClassesRDF` is repeated.
  Resources are served from the active theme's own folder only (no fallback),
  so every image the layout asks for must exist in `pheno/images`.
- `pheno-colors.sh` rewrites hardcoded teal/blue hex colors (`#00a38d`,
  `#007bff`, `#448aff`, ...) in `*/front/src` and the default theme to PheNo
  greens. Needed because ~370 components use `<style scoped>`, which a theme
  stylesheet cannot override. Re-check the color list on each OpenSILEX upgrade.
- Activate with `front: { theme: "opensilex-front#pheno" }` in
  `k8s/opensilex/opensilex.yml` (only after an image containing the theme is
  deployed, otherwise the theme lookup 404s). Prod and test both set
  `applicationName: "PheNo PHIS"` there too (test: `k8s/test/opensilex.yml`).
- `opensilex-front/front/public/` is outside the theme, so the build step also
  copies `pheno-theme/public/*` over it (favicons with transparent background,
  loading-screen mark `opensilex.png`) and `sed`s `index.html`: tab title and
  loader texts to "PheNo PHIS", loader ring `#5dc599` -> `#3d8526`, logo sized
  150px and nudged `translateY(8px)`, ring margin 6px -> 3px (upstream quirk
  puts the ring 3px off centre). The 8px was picked by comparing 0/4/6/8/10/13px
  renders side by side (mark bbox is centred but its square top corner crowds
  the ring, so it looks high).
- Login carousel keeps the default photos; only the OpenSILEX-branded first
  slide `opensilex-login-bg.png` is replaced by a photo.

### Changing the theme later

Theme edits need a new image (the theme lives in the OpenSILEX jar): run the
`build-opensilex.yml` workflow with `opensilex_tag=1.5.4` and a new
`image_version` (never reuse a tag). The Maven step is flaky upstream
(swagger-codegen skips 2 models); rerun once before debugging. Then roll
`phis-test` (`kubectl set image deployment/opensilex opensilex=<image> -n phis-test`),
check, and bump the tag in `k8s/opensilex/deployment.yaml` on `main` for prod
(Flux rolls it; PVCs untouched). A browser that already loaded the app shows
the old colours/favicon until a hard reload (Ctrl+Shift+R).

Quick preview without a build: compile the default theme SCSS plus
`pheno-theme/_pheno.scss` with sass and swap it into the live page with
Playwright `route()` on `/rest/vuejs/theme/<module>/<theme>/style.css` and
`/resource?filePath=`. Scoped Vue colours only show after a real build.

Known leftovers: login language button shows the raw key
`LoginComponent.language.nb` and a light-blue focus ring; bootstrap "info"
cyan buttons/badges are not recoloured.

## Active Patches

The build applies patches in filename order — `002` → `016` — via a shell glob
in `opensilex-build-step.docker` (`for patch in /patches/*.patch`). Several
patches edit the same file (`AuthenticationAPI.java` especially), and later
patches assume earlier ones already applied, so **don't rename or renumber
existing patches** — a gap or reorder will make a later diff fail to apply.

Listed below newest-first (016, then 012 → 002) for readability; that is *not* the
apply order.

### 016-data-import-chunked-insertion.patch

A CSV data import (PHIS's own page, `POST /core/data/import`) of more than a few
thousand values failed with the error toast "The selected provenance is
'undefined'" (a misleading stock message, see below), and on the server with a
`NullPointerException` in `DataImportLogic.getHeadersFrom`.

**Cause** (found 2026-12-14, reproduced on phis-test): upstream inserts the whole
file in ONE MongoDB transaction. Every value has many index entries (about 19 per
value, about 31 with three device columns, patch 015), and a transaction keeps all
its writes in WiredTiger's cache until it commits. On a cache of a few hundred MB a
file of a few thousand values ends in `WriteConflict` (code 112) after waiting on
the cache (measured: 3,120 values ok and 3,432 failed at 256 MB; 7,488 ok and
18,720 failed at 512 MB). `handleDataInsertion` swallowed that
`MongoCommandException` as an "unknown duplicate", the transaction aborted,
`withTransaction` retried the lambda, and the retry read the upload a second time:
empty, so the header line was null. The upstream "too large" limit (`SIZE_MAX`
10,000) counts rows, not values, so it never warned.

**Fix:** `importCSVData` no longer wraps the whole import in one transaction. The
validation runs outside any transaction (it only reads), and
`handleDataInsertion` inserts the data in chunks of 1,000 values, each chunk in a
transaction of its own (the data logic starts one when it has no client session).
If a chunk fails, the chunks already committed and the batch record are deleted
(`removeInsertedBatch`), so a failed import still leaves nothing behind. A database
error that is not a duplicate key (for instance a write conflict) is now reported
as "The database could not write part of this file. Nothing was imported." and
not as a duplicate. The annotations on objects are made with the first chunk only,
and the document with the zipped CSV is saved only when everything was inserted.

**Files**: `DataImportLogic.java` (`importCSVData`, `handleDataInsertion`, new
`removeInsertedBatch`). Applies after 015.

**Not changed** (stock behaviour, left alone): the import form's "Use the standard
provenance" switch is on by default and shows "The selected provenance is
'undefined'" for ANY failed import when no provenance named `standard_provenance`
exists. Its front-end code is in `DataImportForm.vue`.

### 012-fix-group-profile-dropdown-duplicates.patch

The group-edit "Users and profiles" screen shows the same profile (e.g.
"Researcher profile") once per user sharing it, instead of once, and the
dropdown doesn't reliably show the right profile as selected.

**Cause**: two bugs stacked. (1) `GroupUserProfileForm.vue`'s
`profileOptionsWithFallback` getter adds a "fallback" dropdown option for
any `profile_uri` used by a group member but not present in the master
`profilesList` (`getAllProfiles()`), comparing URIs by exact string
equality. But `GroupDAO.search()` (the endpoint that actually feeds this
modal) returns `profile_uri` as an expanded IRI
(`https://.../id/profile/x`), while `getAllProfiles()` returns the same
profile compact/prefixed (`phis:id/profile/x`) — same profile, different
string, so every row was treated as "unknown". (2) The select's bound
`:value` only trimmed trailing slashes, so it couldn't resolve that same
mismatch either, meaning even a correctly deduped list wouldn't display
the right item as selected. Confirmed on prod (2026-09-16): a group with 4
users all on the same valid, non-orphaned `researcher_profile` URI
produced 4 identical dropdown rows for that profile (later 1, after a
first-pass fix that deduped by exact string but hadn't yet found the
format mismatch). Upstream bug, unfixed on `develop` 2026-09-16.

**Fix**: compare and dedupe `profile_uri` by a new `canonicalUri()` helper
(the URI's path local to its scheme+host or prefix) instead of exact
string equality, and resolve the select's bound value through the same
canonicalization (`resolveSelectValue()`).

**Files**: `GroupUserProfileForm.vue` (rewrites `profileOptionsWithFallback`,
adds `canonicalUri()` and `resolveSelectValue()`)

### 011-fix-organization-search-duplicate-models.patch

`GET /rest/core/organisations` returned HTTP 400/500 for every **non-admin**
as soon as any organisation had a group attached (`os-sec:hasGroup`).

**Cause**: `OrganizationDAO.searchWithoutFilters` adds `addOrganizationAccessClause`
for non-admins — a `{ group-hierarchy branch } UNION { no-group branch }`. An
organisation reachable through a group in its `hasPart` hierarchy can be emitted
on multiple non-contiguous rows, yielding duplicate `OrganizationModel`s for one
URI. `SPARQLListFetcher.updateModels()` throws *"Multiple results with the same
URI ... at index N"*, and the `userOrganizationCache.put(... toMap ...)` right
after would throw on the duplicate key. Admins skip the access clause entirely.

**Fix**: dedupe `models` by URI (first wins) before the list fetcher. Upstream
bug, unfixed on `develop` 2026-09-02.

**Files**: `OrganizationDAO.java` (+12 lines in `searchWithoutFilters`)

### 010-fix-profile-getbyuseruri-null-guard.patch

Guards `ProfileDAO.getByUserURI` against a null URI.

**Cause**: `/rest/vuejs/user_config` is not `@ApiProtected`; a request without a
valid token resolves to `AccountModel.getAnonymous()` (URI = null). For a
non-admin the menu build calls `AccountDAO.getCredentialList(user.getUri())` →
`ProfileDAO.getByUserURI(null)` → `SPARQLDeserializers.nodeURI(null)` returns
null → Jena renders the triple object as the bare token `ANY` → GraphDB
`MALFORMED QUERY ... after prefix "ANY"`. The exception is swallowed so the menu
silently comes back empty. Every opensilex restart invalidates all JWTs (fresh
RSA keypair, in-memory session registry), so stale-token non-admins hit this on
any page.

**Fix**: `if (uri == null) return Collections.emptyList();`. Upstream bug,
unfixed on `develop` 2026-09-02.

**Files**: `ProfileDAO.java` (+3 lines in `getByUserURI`)

### 007-fix-group-user-profile-cleanup.patch

Fixes an orphaned-record bug in group/user management, without racing
upstream's own cleanup.

**Root cause**: `AccountDAO.delete()` didn't clean up an account's
`GroupUserProfile` records before deleting the account, which could leave
the delete blocked (`URI is linked with other resources`) or leave orphans
behind. Separately, `GroupDAO.update()` diffs a group's `GroupUserProfile`
URIs before/after the update and deletes any that disappeared — but
`GroupModel.userProfiles` is upstream `cascadeDelete=true, autoUpdate=true`,
so `sparql.update(group)` already deletes a removed member's
`GroupUserProfile` as part of the same call. Deleting the same
already-gone URI a second time threw `NotFoundURIException` ("URI not
found : ..."), even though the removal itself had already succeeded —
surfacing a spurious error on the group-edit screen (2026-09-02).

**Fix**: `AccountDAO.delete()` calls a new `cleanOrphanedGroupUserProfiles()`
step first, which removes any `GroupUserProfile` no longer referenced by a
parent group. `GroupDAO.update()`'s manual cleanup now wraps its delete in
`try/catch(NotFoundURIException)` — a no-op when upstream's own
cascadeDelete already got there first.

**Files**: `GroupDAO.java`, `AccountDAO.java`

**Symptom if missing**: deleting a user account from the OpenSILEX UI can
fail with a "linked with other resources" error; removing a member from a
group succeeds but the group-edit screen shows `Error: URI not found :
phis:id/group/<n>` and the member count doesn't update until a refresh.

### 004-default-feide-login.patch

UI-only change: when Feide (OpenID SSO) is configured, show the SSO button(s) directly on the login screen instead of behind a "select login method" dropdown. Password login stays available underneath.

**Files**: `DefaultLoginComponent.vue`

### 003-fix-reset-password-token.patch

Fixes two bugs in the password-reset flow (shipped in image `1.5.0.3`):

1. **Token expiry** (`AuthenticationService.java`): `Thread.sleep(getRenewTokenExpiresInSec())` passed seconds to a method that takes milliseconds. Tokens expired in ~86 seconds instead of 24 hours. Fixed: `* 1000L`.

2. **Reset URL construction** (`AuthenticationAPI.java`): `Paths.get()` normalizes `https://` to `https:/` (filesystem path logic). `URLEncoder.encode()` encoded `:` to `%3A` in the token. Fixed: plain string concatenation.

### 002-openid-auto-group-assignment.patch

Automatically assigns new password/OpenID/SAML users to a default group on first login, instead of leaving them with zero permissions.

**Root cause**: OpenSILEX didn't assign any group to a newly-created account after authentication.

**Fix**: calls `SecurityAutoAssignmentService.assignToDefaultGroupIfNew()` from all three login paths in `AuthenticationAPI.java` (password, OpenID, SAML). The service itself (new file, adds the user to the "Users" group with the "Default profile" if the user has no group yet) is part of this patch.

**Removed 2026-11-17**: patches 005 (self-registration), 006 (invite flow), 008 (batch SO import: no calls in the ingress logs since 2026-10-02, the portal posts objects one by one) and 009 (upstream fixed it in 1.5.6) were dropped. 005 and 006 had no recorded use; 006's "pending researcher" branch was removed from the service, so researchers are moved to the Researchers group by an admin.

## Build Files

| File | Purpose |
|------|---------|
| `opensilex-build-step.docker` | Dockerfile — clones upstream OpenSILEX, applies patches, runs Maven build |
| `opensilex-runtime-patch.docker` | Runtime image — copies built artifacts into the final image |
| `feide-openid-config.yml` | OpenID config template injected during build |
| `nginx-opensilex.conf` | nginx reverse proxy config for HTTPS |

## Adding a New Patch

1. Create `NNN-description.patch` in this directory
2. Reference it in `opensilex-build-step.docker`
3. Trigger `build-opensilex.yml` with a new `image_version`
