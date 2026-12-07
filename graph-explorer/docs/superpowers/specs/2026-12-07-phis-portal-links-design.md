# Moving between PHIS and the portal

Status: draft, awaiting approval (2026-12-07).

## Why

PHIS and the portal are two views of the same things. Going from one to the other should be one click and land on
the item you were looking at.

## Goals

- PHIS has a "Data portal" menu entry. From an item's page it opens that item in the portal; otherwise the portal's front.
- The portal has "Go to PHIS" in its header and "Open in PHIS" on an item's page.
- Test server only for now. Production is not touched in any way.

Not goals: coming back to the portal after signing in, a production rollout, links inside PHIS pages.

## What was checked (throwaway test against the test PHIS, 2026-12-07)

- A module can be hand-written: one menu file and one script, no front-end build. Its page component needs an
  `options: {}` field, or PHIS hangs while loading it.
- The page component sees the page you came from, including the item's URI.
- Modules are `.jar` files in `/home/opensilex/bin/modules`.
- PHIS gives every main kind of item its own address under `/app/`.
- Not checked yet: the real jar (an empty Java class) being picked up by the server.

## Approaches

| Approach | Trade-off |
|---|---|
| **Own module, added to the test server only** (chosen) | No PHIS code or image changes; a second step is needed to ship it to production |
| Own module built into the image | Production gets the menu entry too, and must be told to hide it |
| Patch to the PHIS front end | Another patch to carry through upgrades |

## Design

**Module** `opensilex-portal`, in `tools/modules/opensilex-portal/`: an empty `OpenSilexModule` class, the service
registration file, `front/opensilex.front.yml` (the menu entry) and the script. A small build script produces the jar.

**Getting it onto the test server:** the jar is a few kilobytes, kept in a ConfigMap in `phis-test` and mounted as one
file in the modules folder. Adding it restarts the test PHIS (confirmed first). Removing the mount undoes it.

**The address between them:** `/portal/#browse&open=<full URI>&type=<portal type>`. The portal turns the URI into the id
it uses, opens the item, and shows a plain message if it cannot. The script only ever goes to `/portal/` on the same
address.

**In the portal:** both links appear only when each person signs in as themselves. That is the only case where the
portal and its PHIS share an address; the open portal would otherwise link into production. "Go to PHIS" and
"Open in PHIS" open in a new tab, so unfinished work in the portal stays. Kinds without a PHIS page get no "Open in PHIS".

**From PHIS** the portal opens in the same tab, so Back returns.

## Verification

Tests in the portal for the address (known item, unknown item, hostile text) and for when the links show. On the test
server: the menu entry from an experiment, an object, a device and the front page, and both portal links.
