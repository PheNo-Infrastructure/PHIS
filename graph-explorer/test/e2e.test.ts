import { test as nodeTest, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { handleRequest } from "../src/index.ts";
import { NODE_TYPES } from "../src/node-types.ts";
import { LIVE_ONLY } from "./live-only.ts";

// With NO_LIVE_PHIS=1 (CI, which has only a fake PHIS answering empty lists) the tests listed in live-only.ts skip themselves.
const live = new Set(LIVE_ONLY);
const test = ((name: string, ...rest: any[]) => process.env.NO_LIVE_PHIS === "1" && live.has(name)
  ? nodeTest(name, { skip: "needs live PHIS" }, () => {})
  : (nodeTest as any)(name, ...rest)) as typeof nodeTest;

// Browser-level regression check: catches breakage that only shows up once
// JS actually runs in a page (a console error, a wired category regressing
// back to fake hardcoded data). Does NOT assert row counts > 0 — several real
// OpenSILEX categories are legitimately empty in this PHIS instance right now
// (scientific objects, variables, datafiles, provenances, documents), and a
// count assertion would make the test flaky as real data changes.

// One browser for the whole file (launching one per test was most of each test's cost), a fresh context per test.
let sharedBrowser: Promise<import("playwright").Browser> | null = null;
after(async () => { if (sharedBrowser) await (await sharedBrowser).close(); });

// Tells the page to count what is in flight (fetches and timers under 1.5 s), so idle() can wait for exactly that
// instead of a fixed sleep.
const COUNT_PENDING = () => {
  (window as any).__busy = 0;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (...a: Parameters<typeof fetch>) => { (window as any).__busy++; return nativeFetch(...a).finally(() => { (window as any).__busy--; }); };
  const st = window.setTimeout.bind(window), ct = window.clearTimeout.bind(window), live = new Set<number>();
  (window as any).setTimeout = (fn: any, ms?: number, ...rest: any[]) => {
    if (typeof fn !== "function" || (ms ?? 0) > 1500) return st(fn, ms, ...rest);
    const id: number = st(() => { live.delete(id); (window as any).__busy--; fn(...rest); }, ms, ...rest) as unknown as number;
    live.add(id); (window as any).__busy++;
    return id;
  };
  (window as any).clearTimeout = (id: number) => { if (live.delete(id)) (window as any).__busy--; ct(id); };
};
// Resolves once nothing has been in flight for a few frames in a row (replaces waitForTimeout).
const tab = (page: import("playwright").Page, key: string) => page.locator(`.import-tab[data-tab="${key}"]`).click(); // the import review shows one step at a time
async function idle(page: import("playwright").Page) {
  await page.evaluate(() => new Promise<void>((resolve) => {
    let calm = 0;
    const tick = () => { calm = (window as any).__busy === 0 ? calm + 1 : 0; calm >= 3 ? resolve() : requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }));
}

async function withServerAndBrowser(fn: (base: string, page: import("playwright").Page) => Promise<void>) {
  const server = createServer(handleRequest);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const browser = await (sharedBrowser ??= chromium.launch());
  const context = await browser.newContext();
  const page = await context.newPage();
  if (process.env.E2E_TIMEOUT_MS) page.setDefaultTimeout(Number(process.env.E2E_TIMEOUT_MS)); // a short wait when classifying failures
  await page.addInitScript(() => { try { localStorage.setItem("showTree", "1"); } catch {} }); // the selection tree pane is hidden by default
  await page.addInitScript(() => { try { if (!localStorage.getItem("selOpen")) localStorage.setItem("selOpen", "1"); } catch {} }); // the selection window, as someone who keeps it open
  await page.addInitScript(COUNT_PENDING);
  // The embedded graph would otherwise read the real /api/graph (live PHIS, cached in the server process): once an earlier test had filled that cache, its legend showed up in the Selection pane and moved every button below it.
  // An empty graph by default; a test that needs a graph registers its own route afterwards (the last route wins).
  await page.route("**/api/graph", (r) => r.fulfill({ status: 200, contentType: "application/json", body: '{"nodes":[],"edges":[]}' }));
  // The Overview's chart reads one variable's values and the scores that pick its start; the fake PHIS has neither, so by default
  // there is nothing to draw (a test that needs values registers its own route afterwards).
  await page.route("**/api/experiment-effect*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: '{"scores":{}}' }));
  await page.route("**/api/experiment-overview*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: '{"variable":{"id":"v","name":"v","unit":""},"columns":[],"plants":[]}' }));
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  // The browser logs every 4xx answer by itself; a test that stubs a refusal expects that line, a script error is still a failure.
  page.on("console", (msg) => { if (msg.type() === "error" && !/^Failed to load resource: the server responded with a status of 4\d\d/.test(msg.text())) consoleErrors.push(msg.text()); });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  try {
    await fn(`http://localhost:${port}`, page);
    assert.deepEqual(consoleErrors, [], "expected no console errors");
    assert.deepEqual(pageErrors, [], "expected no uncaught page errors");
  } finally {
    await context.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function openRow(page: import("playwright").Page, text: string) {
  const row = page.locator(".row[data-id]", { hasText: text }).first();
  await row.locator(".row-nav").click();
  await idle(page);
}

const WIRED_CATEGORIES: Array<{ branch: string; hub?: string; label: string; fakeIdPrefix: string }> = [
  { branch: "Scientific Organization", label: "Organizations", fakeIdPrefix: "org-" },
  { branch: "Scientific Organization", label: "Experiments", fakeIdPrefix: "exp-" },
  { branch: "Scientific Information", label: "Factors", fakeIdPrefix: "fac-irrigation" },
  { branch: "Scientific Organization", label: "Projects", fakeIdPrefix: "proj-" },
  { branch: "Scientific Organization", label: "Facilities", fakeIdPrefix: "fac-" },
  { branch: "Scientific Organization", label: "Devices", fakeIdPrefix: "dev-" },
  { branch: "Scientific Organization", label: "Sites", fakeIdPrefix: "site-" },
  { branch: "Scientific Organization", label: "Persons", fakeIdPrefix: "person-" },
  { branch: "Scientific Information", label: "Scientific Objects", fakeIdPrefix: "so-" },
  { branch: "Scientific Information", hub: "Variables", label: "Variables", fakeIdPrefix: "var-" },
  { branch: "Scientific Information", label: "Germplasm", fakeIdPrefix: "germ-" },
  { branch: "Data", label: "Data files", fakeIdPrefix: "datafile-" },
  { branch: "Data", label: "Provenances", fakeIdPrefix: "prov-" },
  { branch: "Data", label: "Events", fakeIdPrefix: "event-" },
  { branch: "Data", label: "Documents", fakeIdPrefix: "doc-" },
];

// These click through the real PHIS lists, so CI (no PHIS: NO_LIVE_PHIS=1) skips them; locally, with .env, they run.
const NO_LIVE_PHIS = process.env.NO_LIVE_PHIS === "1";
for (const { branch, hub, label, fakeIdPrefix } of WIRED_CATEGORIES) {
  test(`e2e: ${label} category loads without fake ids or console errors`, { skip: NO_LIVE_PHIS && "needs live PHIS" }, async () => {
    await withServerAndBrowser(async (base, page) => {
      await page.goto(base + "/#browse");
      await idle(page);
      await openRow(page, branch);
      if (hub) await openRow(page, hub);
      await openRow(page, label);

      const rowIds = await page.locator("#rowlist .row").evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.id));
      for (const id of rowIds) {
        assert.ok(!id?.startsWith(fakeIdPrefix), `row id "${id}" looks like old hardcoded fake data`);
      }
    });
  });
}

test("e2e: every type referenced in ADJACENT has a TYPES style, except the documented Variable-decomposition exceptions", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);

    // ADJACENT/TYPES are top-level `const` in a plain (non-module) <script>, so they're
    // lexical bindings visible by bare identifier in page scope, not window properties.
    const { adjacentTypes, styledTypes } = await page.evaluate(() => {
      /* eslint-disable no-undef */
      const adjacentTypes = new Set<string>();
      for (const [key, values] of Object.entries(ADJACENT as Record<string, string[]>)) {
        adjacentTypes.add(key);
        for (const v of values) adjacentTypes.add(v);
      }
      return { adjacentTypes: [...adjacentTypes], styledTypes: Object.keys(TYPES) };
      /* eslint-enable no-undef */
    });

    // Variable's decomposition sub-types are deliberately unstyled/unbrowsable — shown
    // inline on a Variable's own detail view, never as independent nodes.
    const KNOWN_UNSTYLED = new Set(["entity", "entity_of_interest", "characteristic", "method", "unit"]);
    const styled = new Set(styledTypes);
    for (const type of adjacentTypes) {
      if (KNOWN_UNSTYLED.has(type)) continue;
      assert.ok(styled.has(type), `type "${type}" appears in ADJACENT but has no TYPES style — it will silently render grey`);
    }
  });
});

test("e2e: the mockup's LINKABLE_TYPES stays in sync with node-types.ts's real NODE_TYPES keys", async () => {
  // LINKABLE_TYPES is a hand-maintained companion list (same pattern as CATEGORY_FOR_TYPE) so
  // "Link selection" only appears when at least one pair /api/link can actually resolve is
  // present — this is the drift check, same role as the ADJACENT/TYPES test above.
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    // LINKABLE_TYPES is a top-level `const` in a plain (non-module) <script>, so it's a
    // lexical binding visible by bare identifier in page scope, not a window property.
    const linkableTypes: string[] = await page.evaluate(() => {
      /* eslint-disable no-undef */
      return [...(LINKABLE_TYPES as Set<string>)];
      /* eslint-enable no-undef */
    });
    const writable = Object.entries(NODE_TYPES).filter(([, c]) => (c.actions ?? ["link"]).includes("link")).map(([t]) => t);
    assert.deepEqual(new Set(linkableTypes), new Set(writable));
    const pagePairs: string[] = await page.evaluate(() => [...(IN_EXPERIMENT_PAIRS as Set<string>)]);
    const realPairs = Object.entries(NODE_TYPES).flatMap(([t, c]) => Object.keys(c.inExperiment?.byType ?? {}).map((o) => `${t}:${o}`));
    assert.deepEqual(new Set(pagePairs), new Set(realPairs), "IN_EXPERIMENT_PAIRS drifted from NODE_TYPES' inExperiment.byType");
  });
});

test("e2e: '+ New' menu shows the INTERSECTION of creatable types across a real multi-selection", async (t) => {
  // A single new node gets linked to every selected item at once, so the menu must offer only
  // types adjacent to ALL selected nodes — not the union of what's adjacent to any one of them.
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);

    // Select one real Experiment
    await openRow(page, "Scientific Organization");
    await openRow(page, "Experiments");
    if (!(await page.locator("#rowlist .row").first().waitFor({ timeout: 8000 }).then(() => true, () => false))) { t.skip("needs a live PHIS with at least one experiment (this one is not stubbed)"); return; }
    await page.locator("#rowlist .row").first().click();
    await idle(page);

    await page.locator("#newBtn").click();
    await idle(page);
    const soloItems = await page.locator("#newList .newmenu-item").allTextContents();
    // ADJACENT.experiment in full — 7 types, proving the solo case is unconstrained.
    assert.deepEqual(
      new Set(soloItems.map((s) => s.replace("in PHIS for now", "").replace("make it first", "").trim())),
      new Set(["organization", "facility", "project", "person", "factor", "scientific object", "group", "annotation"])
    );
    // Types the app can't create yet stay listed, but greyed and saying where to do it.
    assert.equal(await page.locator("#newList .newmenu-item", { hasText: "factor" }).isDisabled(), false, "a factor can be created for one experiment");
    assert.equal(await page.locator("#newList .newmenu-item", { hasText: "person" }).isDisabled(), true);
    assert.match(await page.locator("#newList .newmenu-item", { hasText: "person" }).textContent() ?? "", /make it first/, "a person needs a role in an experiment, so they are made first and added afterwards");
    assert.equal(await page.locator("#newList .newmenu-item", { hasText: "project" }).isDisabled(), false);
    await page.locator("#newBtn").click(); // close

    // Ctrl-click a real Project into the selection too
    await page.locator(".crumb", { hasText: "Graph" }).click(); await openRow(page, "Scientific Organization");
    await idle(page);
    await openRow(page, "Projects");
    if (!(await page.locator("#rowlist .row").first().waitFor({ timeout: 8000 }).then(() => true, () => false))) { t.skip("needs a live PHIS with at least one project (this one is not stubbed)"); return; }
    await page.locator("#rowlist .row").first().click({ modifiers: ["Control"] });
    await idle(page);

    await page.locator("#newBtn").click();
    await idle(page);
    const comboItems = await page.locator("#newList .newmenu-item").allTextContents();
    // ADJACENT.experiment ∩ ADJACENT.project = {project, person} — strictly smaller than
    // either operand alone, which is what proves this is really an intersection and not,
    // say, "whichever set happens to come from the first selected item."
    assert.deepEqual(new Set(comboItems.map((s) => s.replace("in PHIS for now", "").replace("make it first", "").trim())), new Set(["project", "person", "annotation"]));
  });
});

test("e2e: 'Visibility…' shows only when everything selected has the flag; 'Make public' PUTs isPublic per item", async (t) => {
  await withServerAndBrowser(async (base, page) => {
    const puts: any[] = [];
    await page.route("**/api/node", (r) => { puts.push(r.request().postDataJSON()); return r.fulfill({ status: 200, contentType: "application/json", body: "{}" }); });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Experiments");
    if (!(await page.locator("#rowlist .row").first().waitFor({ timeout: 8000 }).then(() => true, () => false))) { t.skip("needs a live PHIS with at least one experiment (this one is not stubbed)"); return; }
    await page.locator("#rowlist .row").first().click();
    await idle(page);
    assert.equal(await page.locator("#visBtn").count(), 1);

    await page.locator("#visBtn").click();
    await page.locator("#visMenu [data-public=true]").click();
    await idle(page);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].type, "experiment");
    assert.equal(puts[0].isPublic, true);
    assert.match(await page.locator("#toast").textContent() ?? "", /Made 1 public/);

    // A project has no visibility flag, so a mixed selection hides the button.
    await page.locator(".crumb", { hasText: "Graph" }).click(); await openRow(page, "Scientific Organization");
    await openRow(page, "Projects");
    if (!(await page.locator("#rowlist .row").first().waitFor({ timeout: 8000 }).then(() => true, () => false))) { t.skip("needs a live PHIS with at least one project (this one is not stubbed)"); return; }
    await page.locator("#rowlist .row").first().click({ modifiers: ["Control"] });
    await idle(page);
    assert.equal(await page.locator("#visBtn").count(), 0);
  });
});

test("e2e: '+ New' menu shows the honest empty state when a multi-selection shares no adjacent type", async () => {
  await withServerAndBrowser(async (base, page) => {
    // A factor must exist for the Factors category to select anything; live PHIS may have none (the demo reset removes the only one).
    await page.route("**/api/factors", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: "phis:id/factor/f1", type: "factor", label: "Treatment" }]) }));
    await page.goto(base + "/#browse");
    await idle(page);

    // Select the Factors category (group-select = every factor) and ctrl-click the
    // Germplasm category (every germplasm) — ADJACENT.factor ∩ ADJACENT.germplasm = {}.
    await openRow(page, "Scientific Information");
    await page.locator(".row[data-id]", { hasText: "Factors" }).first().click();
    await idle(page);
    await page.locator(".row[data-id]", { hasText: "Germplasm" }).first().click({ modifiers: ["Control"] });
    await idle(page);

    await page.locator("#newBtn").click();
    await idle(page);
    const text = await page.locator("#newList").textContent();
    assert.match(text ?? "", /Nothing can be linked to all of these at once/);
  });
});

test("e2e: browsing a category with nothing selected offers a standalone \"+ New <type>\" that needs no link", async () => {
  // POST /api/create is intercepted — same reasoning as the linked-creation test below.
  await withServerAndBrowser(async (base, page) => {
    let capturedBody: unknown = null;
    await page.route("**/api/create", (route) => {
      capturedBody = route.request().postDataJSON();
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ id: "phis:id/organization/mock-new-org", type: "organization", label: "Mock New Org" }),
      });
    });
    page.on("dialog", (dialog) => dialog.accept("Mock New Org"));

    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Organizations");

    // Nothing selected yet — the idle actionbar offers a standalone create, not the
    // selection-driven "+ New" menu.
    await idle(page);
    const standaloneBtn = page.locator("#newStandaloneBtn");
    assert.match((await standaloneBtn.textContent()) ?? "", /\+ New organization/);

    await standaloneBtn.click();
    await idle(page);

    assert.deepEqual(capturedBody, { type: "organization", name: "Mock New Org", links: [], fields: {} });
    assert.match((await page.locator("#toast").textContent()) ?? "", /Created Mock New Org/);
    // No ", linked to ..." suffix — this really was standalone.
    assert.doesNotMatch((await page.locator("#toast").textContent()) ?? "", /linked to/);

    const rowText = await page.locator("#rowlist").textContent();
    assert.match(rowText ?? "", /Mock New Org/);
  });
});

test("e2e: standalone \"+ New site\" picks organization(s) first (same click rules), then creates linked to all of them", async () => {
  // A site can't exist without an organization (OpenSILEX refuses it), so instead of POSTing
  // links: [] and failing, the standalone button opens the picker locked to organizations.
  await withServerAndBrowser(async (base, page) => {
    let capturedBody: any = null;
    await page.route("**/api/create", (route) => {
      capturedBody = route.request().postDataJSON();
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ id: "phis:id/organization/site.mock", type: "site", label: "Mock Site" }),
      });
    });
    page.on("dialog", (dialog) => dialog.accept("Mock Site"));

    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Sites");
    await idle(page);

    const btn = page.locator("#newStandaloneBtn");
    assert.match((await btn.textContent()) ?? "", /\+ New site/);
    await btn.click();
    await idle(page);

    // Locked straight onto organizations — no type list, no "‹ Types" back button.
    assert.equal(await page.locator(".linkmenu-back").count(), 0);
    const rows = page.locator("#linkPickerBody .newmenu-item");
    await rows.first().waitFor({ state: "visible" });
    const orgCount = await page.evaluate(() => CATEGORY_ITEMS[CATEGORY_FOR_TYPE.organization].length);
    assert.equal(await rows.count(), Math.min(orgCount, 200));

    // Same rules as every other list: plain click replaces, ctrl adds.
    await rows.nth(0).click();
    await rows.nth(1).click();
    assert.equal(await page.locator("#linkPickerBody .newmenu-item.selected").count(), 1);
    await rows.nth(2).click({ modifiers: ["Control"] });
    assert.match((await page.locator(".linkmenu-confirm").textContent()) ?? "", /Create site in 2 organizations/);

    const pickedLabels = await page.locator("#linkPickerBody .newmenu-item.selected").allTextContents();
    await page.locator(".linkmenu-confirm").click();
    await idle(page);

    assert.equal(capturedBody.type, "site");
    assert.equal(capturedBody.name, "Mock Site");
    assert.equal(capturedBody.links.length, 2);
    assert.ok(capturedBody.links.every((l: any) => l.type === "organization"));
    const toast = (await page.locator("#toast").textContent()) ?? "";
    assert.match(toast, /Created Mock Site, in /);
    pickedLabels.forEach((l) => assert.ok(toast.includes(l.trim()), `toast should name ${l}`));
  });
});

test("e2e: creating a facility from a selected organization auto-attaches it and it appears when browsing Facilities, without a reload", async () => {
  // POST /api/create is intercepted so this never writes to the real, shared OpenSILEX
  // instance — the backend's own contract (payload shape, DTO field mapping) is covered by
  // the mocked-fetch unit tests in backend.test.ts. This test is only about what the browser
  // does with a successful response: auto-attach into `selection` AND push into the same
  // CATEGORY_ITEMS array the category browser reads, so the new node shows up immediately.
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/create", (route) =>
      route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ id: "phis:id/facility/mock-new", type: "facility", label: "Mock New Facility" }),
      })
    );
    page.on("dialog", (dialog) => dialog.accept("Mock New Facility"));

    await page.goto(base + "/#browse");
    await idle(page);

    await openRow(page, "Scientific Organization");
    await openRow(page, "Organizations");
    await page.locator("#rowlist .row").first().click();
    await idle(page);

    await page.locator("#newBtn").click();
    await idle(page);
    await page.locator("#newList .newmenu-item", { hasText: "facility" }).click();
    await idle(page);

    const toastText = await page.locator("#toast").textContent();
    assert.match(toastText ?? "", /Created Mock New Facility/);

    await page.locator(".crumb", { hasText: "Graph" }).click(); await openRow(page, "Scientific Organization");
    await idle(page);
    await openRow(page, "Facilities");
    const rowText = await page.locator("#rowlist").textContent();
    assert.match(rowText ?? "", /Mock New Facility/);
  });
});

test("e2e: opening a facility shows its real relations, and Rename/Delete work end to end", async () => {
  // /api/node-detail, PUT /api/node and DELETE /api/node are all intercepted — same reasoning
  // as the creation test above: the backend contract is covered by mocked-fetch unit tests in
  // backend.test.ts, this test is only about what the browser does with those responses.
  await withServerAndBrowser(async (base, page) => {
    let relations = [
      { label: "Organizations", field: "organizations", items: [{ id: "org-x", type: "organization", label: "Mock Org" }] },
    ];
    await page.route("**/api/node-detail*", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: "mock-facility-uri", relations }) })
    );

    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Facilities");
    await page.locator("#rowlist .row .row-nav").first().click();
    await idle(page);

    // Real relations replaced "No connections found".
    const detailText = await page.locator("#detailBody").textContent();
    assert.match(detailText ?? "", /Mock Org/);
    assert.doesNotMatch(detailText ?? "", /No connections found/);

    // Rename
    page.once("dialog", (dialog) => dialog.accept("Renamed Facility"));
    await page.route("**/api/node*", (route) => {
      if (route.request().method() !== "PUT") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
      }
      const reqBody = route.request().postDataJSON() as { name?: string; unlink?: { field: string; uri: string } };
      if (reqBody.unlink) {
        relations = relations
          .map((r) => (r.field === reqBody.unlink!.field ? { ...r, items: r.items.filter((it) => it.id !== reqBody.unlink!.uri) } : r))
          .filter((r) => r.items.length);
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ id: "mock-facility-uri", type: "facility", label: "Renamed Facility", relations }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ id: "mock-facility-uri", type: "facility", label: "Renamed Facility" }),
      });
    });
    await page.locator("#renameNodeBtn").click();
    await idle(page);
    assert.match(await page.locator("#toast").textContent() ?? "", /Renamed to Renamed Facility/);
    assert.match(await page.locator(".node-title").textContent() ?? "", /Renamed Facility/);

    // Delete while relations still exist: routes into the unlink view instead of failing.
    await page.locator("#deleteNodeBtn").click();
    await idle(page);
    assert.match(await page.locator("#detailBody").textContent() ?? "", /UNLINK MODE/);
    // Cancel exits the mode without unlinking anything.
    await page.locator("#cancelUnlinkBtn").click();
    await idle(page);
    assert.doesNotMatch(await page.locator("#detailBody").textContent() ?? "", /UNLINK MODE/);
    assert.match(await page.locator("#detailBody").textContent() ?? "", /Mock Org/);
    // Re-enter to continue the flow below.
    await page.locator("#deleteNodeBtn").click();
    await idle(page);

    // Unlink the one relation — the view should drop back to normal once nothing's left.
    await page.locator(".chip-unlink").click();
    await idle(page);
    assert.doesNotMatch(await page.locator("#detailBody").textContent() ?? "", /UNLINK MODE/);

    // Delete again: now succeeds for real.
    page.once("dialog", (dialog) => dialog.accept());
    await page.locator("#deleteNodeBtn").click();
    await idle(page);
    assert.match(await page.locator("#toast").textContent() ?? "", /Deleted Renamed Facility/);
    const rowText = await page.locator("#rowlist").textContent();
    assert.doesNotMatch(rowText ?? "", /Renamed Facility/);
  });
});

test("e2e: a scientific object's experiment box shows its name there; Rename in the box renames that copy only and reloads the page", async () => {
  await withServerAndBrowser(async (base, page) => {
    let nameInB = "P1";
    const puts: any[] = [];
    const box = (id: string, label: string, name: string) => ({ id, type: "experiment", label, name, groups: [{ label: "Germplasm", field: "hasGermplasm", type: "germplasm", addable: true, items: [] }] });
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      uri: "so-1", actions: ["rename", "delete", "link"], deleteRemovesLinks: true,
      relations: [{ label: "In experiments", field: "experiment", items: [box("exp-a", "Trial A", "P1"), box("exp-b", "Trial B", nameInB)] }],
    }) }));
    await page.route("**/api/node", (r) => {
      const b = r.request().postDataJSON();
      puts.push(b);
      nameInB = b.name;
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "so-1", type: "scientific_object", label: b.name }) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openNode({ id: "so-1", type: "scientific_object", label: "P1" }));
    await idle(page);
    await page.locator(".box-row", { hasText: "Trial B" }).click(); // several experiments: a list, the picked one's box under it
    const boxB = page.locator(".item-box", { hasText: "Trial B" });
    assert.match(await boxB.innerText(), /Name\s+P1/);

    let asked = "";
    page.once("dialog", (d) => { asked = d.message(); d.accept("P2"); });
    await boxB.locator("[data-rename-in]").click();
    await idle(page);
    assert.equal(asked, "New name for P1 in Trial B?");
    assert.deepEqual(puts, [{ type: "scientific_object", id: "so-1", name: "P2", experiment: "exp-b" }]);
    assert.match(await page.locator(".item-box", { hasText: "Trial B" }).innerText(), /Name\s+P2/, "page fetched again");
    await page.locator(".box-row", { hasText: "Trial A" }).click(); // several experiments: a list, the picked one's box under it
    assert.match(await page.locator(".item-box", { hasText: "Trial A" }).innerText(), /Name\s+P1/);
    assert.match(await page.locator("#renameNodeBtn").innerText(), /Rename/, "the title's Rename is there too");
  });
});

test("e2e: a position's experiment box offers 'Make a plant here': it asks for a name, makes the plant in THAT experiment under this position, says the position keeps its data, and shows where the object stands", async () => {
  await withServerAndBrowser(async (base, page) => {
    const made: any[] = [];
    const box = (id: string, label: string) => ({ id, type: "experiment", label, name: "B1-C1", groups: [] });
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      uri: "so-1", actions: ["rename", "delete", "link"], deleteRemovesLinks: true,
      relations: [
        { label: "In experiments", field: "experiment", items: [box("exp-a", "Trial A"), box("exp-b", "Trial B")] },
        { label: "Stands in", items: [{ id: "fac-1", type: "facility", label: "HOLT_PT_G · Block 1, column 1" }] },
      ],
    }) }));
    await page.route("**/api/make-plant", (r) => {
      made.push(r.request().postDataJSON());
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, plant: { id: "so-new", type: "scientific_object", label: "Plant 7" }, position: "so-1" }) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openNode({ id: "so-1", type: "scientific_object", label: "B1-C1" }));
    await idle(page);
    await page.locator(".box-row", { hasText: "Trial B" }).click(); // several experiments: a list, the picked one's box under it
    await page.locator("details.about > summary").click();
    assert.match(await page.locator("#detailBody").innerText(), /stands in[\s\S]*HOLT_PT_G · Block 1, column 1/i);
    let asked = "";
    page.once("dialog", (d) => { asked = d.message(); d.accept("Plant 7"); });
    await page.locator(".item-box", { hasText: "Trial B" }).locator("[data-make-plant]").click();
    await idle(page);
    assert.equal(asked, "Name of the plant made at B1-C1 in Trial B?");
    assert.deepEqual(made, [{ position: "so-1", experiment: "exp-b", name: "Plant 7" }], "one experiment, the position it is made at");
    assert.match(await page.locator("#toast").textContent() ?? "", /Made the plant Plant 7 at B1-C1 in Trial B\. The position keeps its data\./);
    page.once("dialog", (d) => d.dismiss());
    await page.locator(".box-row", { hasText: "Trial A" }).click(); // several experiments: a list, the picked one's box under it
    await page.locator(".item-box", { hasText: "Trial A" }).locator("[data-make-plant]").click();
    await idle(page);
    assert.equal(made.length, 1, "a cancelled prompt makes nothing");
  });
});

test("e2e: a plant's experiment box shows its measurements as a trend line per variable; hover gives a value, click gives all of them; empty experiments show none; a variable's name opens its page", async () => {
  await withServerAndBrowser(async (base, page) => {
    const box = (id: string, label: string) => ({ id, type: "experiment", label, name: "P1", groups: [] });
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      uri: "so-1", actions: [], relations: [{ label: "In experiments", field: "experiment", items: [box("exp-a", "Trial A"), box("exp-b", "Trial B")] }],
    }) }));
    const asked: string[] = [];
    await page.route("**/api/measurements*", (r) => {
      const exp = new URL(r.request().url()).searchParams.get("experiment")!;
      asked.push(exp);
      const body = exp === "exp-a"
        ? { columns: [{ key: "2025-12-30", times: ["10:00"] }, { key: "2026-01-02", times: ["10:00"] }, { key: "2026-01-03", times: ["10:00"] }],
            variables: [{ id: "var-1", name: "Plant height", unit: "mm", values: [{ v: 12.34567, at: "10:00" }, null, { v: 20, at: "10:00" }] },
                        { id: "var-2", name: "Leaf area", unit: "mm2", values: [{ v: 1, at: "10:00" }, { v: 2, at: "10:00" }, { v: 3, at: "10:00" }] }] }
        : { columns: [], variables: [] };
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openNode({ id: "so-1", type: "scientific_object", label: "P1" }));
    await idle(page);
    const boxA = page.locator(".item-box", { hasText: "Trial A" });
    await boxA.locator(".meas-all").click(); // nothing chosen yet: a prompt, "Show all" looks without choosing
    assert.equal(await boxA.locator(".meas-row").count(), 2, "one row per variable");
    const text = await boxA.locator(".meas-list").innerText();
    assert.match(text, /Plant heights*mm/);
    assert.match(text, /Leaf areas*mm²/);
    await page.locator(".box-row", { hasText: "Trial B" }).click(); // several experiments: a list, the picked one's box under it
    await idle(page);
    assert.equal(await page.locator(".item-box", { hasText: "Trial B" }).locator(".meas-list").count(), 0, "nothing to show -> no list");
    assert.equal(await page.locator(".item-box", { hasText: "Trial B" }).locator("[data-meas-exp]").count(), 0, "and no leftover box");
    await page.locator(".box-row", { hasText: "Trial A" }).click(); // several experiments: a list, the picked one's box under it
    await boxA.locator(".meas-all").click();

    const chart = boxA.locator(".meas-row", { hasText: "Plant height" }).locator(".meas-chart");
    const r = (await chart.boundingBox())!;
    await page.mouse.move(r.x + 2, r.y + r.height / 2);
    assert.match(await chart.locator(".meas-tip").innerText(), /30 Dec 2025 10:00 · 12.35 mm/, "hover names the scan's time and value");
    await page.mouse.move(r.x + r.width - 2, r.y + r.height / 2);
    assert.match(await chart.locator(".meas-tip").innerText(), /3 Jan 2026 10:00 · 20 mm/);

    await chart.click();
    const dlg = page.locator("dialog.meas-dialog");
    assert.equal(await dlg.count(), 1, "clicking the chart opens the full picture");
    const dt = await dlg.innerText();
    assert.match(dt, /Plant height/);
    assert.match(dt, /12.34567/, "every value at full precision");
    assert.equal(await dlg.locator(".meas-values tbody tr").count(), 2, "only scans that have a value");
    if (process.env.MEAS_SHOT) await page.screenshot({ path: process.env.MEAS_SHOT.replace(".png", "-dialog.png") });
    await dlg.locator("[data-close]").click();
    await idle(page);
    assert.equal(await page.locator("dialog.meas-dialog").count(), 0, "Close removes it");
    if (process.env.MEAS_SHOT) await page.screenshot({ path: process.env.MEAS_SHOT, fullPage: true });
    await boxA.locator("a[data-openid='var-1']").click();
    await idle(page);
    assert.match(await page.locator("#detailBody").innerText(), /Plant height/);
    assert.deepEqual([...new Set(asked)].sort(), ["exp-a", "exp-b"]);
  });
});

test("e2e: clicking a relation chip jumps to that resource's own canonical breadcrumb, instead of appending to the current trail", async () => {
  // Regression test for a real bug: opening Org A, following a relation chip to Facility X,
  // used to just push X onto whatever breadcrumb got you to A — so following a chip back from
  // X to A again grew the trail forever (A -> X -> A -> X...) instead of landing back on A's
  // own actual spot in the tree. /api/node-detail is mocked (same reasoning as the other tests
  // above) so this only has to prove the browser's navigation logic, not the backend mapping.
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/node-detail*", (route) => {
      const url = new URL(route.request().url());
      const type = url.searchParams.get("type");
      const relations =
        type === "organization"
          ? [{ label: "Facilities", field: "facilities", items: [{ id: "mock-fac-1", type: "facility", label: "Mock Facility" }] }]
          : [];
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: "mock-uri", relations }) });
    });

    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Organizations");
    await page.locator("#rowlist .row .row-nav").first().click();
    await idle(page);

    // Follow the "Mock Facility" relation chip from the organization's detail pane.
    await page.locator(".chip[data-openid='mock-fac-1']").click();
    await idle(page);

    const crumbs = await page.locator(".crumb").allTextContents();
    // Lands on Facility's own canonical path (Scientific Organization > Facilities > it) —
    // not "...Organizations > <org> > Mock Facility", which is what appending would produce.
    assert.deepEqual(crumbs.map((c) => c.trim()), ["Graph", "Scientific Organization", "Facilities", "Mock Facility"]);
  });
});

test("e2e: germplasm nests under its species — the category lists species, an opened species lists its members, a chip lands on species > member", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/germplasm", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([
        { id: "sp-1", type: "germplasm", label: "Mock Barley" },
        { id: "acc-1", type: "germplasm", label: "Mock Accession", parent: "sp-1" },
        { id: "acc-2", type: "germplasm", label: "Other Accession", parent: "sp-1" },
      ]) })
    );
    await page.route("**/api/node-detail*", (route) => {
      const id = new URL(route.request().url()).searchParams.get("id");
      const relations = id === "exp-x" ? [{ label: "Germplasm", items: [{ id: "acc-2", type: "germplasm", label: "Other Accession" }] }] : [];
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: id, actions: [], relations }) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Information");
    await openRow(page, "Germplasm");
    const rowLabels = () => page.locator("#rowlist .row .row-label").allTextContents();
    assert.deepEqual(await rowLabels(), ["Mock Barley"]);

    await openRow(page, "Mock Barley");
    assert.deepEqual(await rowLabels(), ["Mock Accession", "Other Accession"]);
    await openRow(page, "Mock Accession");
    const crumbs = async () => (await page.locator(".crumb").allTextContents()).map((c) => c.trim());
    assert.deepEqual(await crumbs(), ["Graph", "Scientific Information", "Germplasm", "Mock Barley", "Mock Accession"]);

    // A chip from somewhere else (an experiment) lands under the species too.
    await page.evaluate(() => openNode({ id: "exp-x", type: "experiment", label: "Exp X" }));
    await idle(page);
    await page.locator(".chip[data-openid='acc-2']").click();
    await idle(page);
    assert.deepEqual(await crumbs(), ["Graph", "Scientific Information", "Germplasm", "Mock Barley", "Other Accession"]);
  });
});

test("e2e: a scientific object shows one box per experiment with its germplasm/parent there; 'none' and no-experiment texts; × on the box's experiment in unlink mode", async () => {
  await withServerAndBrowser(async (base, page) => {
    const box = (id: string, label: string, germ: { id: string; label: string }[]) => ({
      id, type: "experiment", label,
      groups: [{ label: "Germplasm", items: germ.map((g) => ({ ...g, type: "germplasm" })) }, { label: "Part of", items: [] }],
    });
    await page.route("**/api/node-detail*", (route) => {
      const id = new URL(route.request().url()).searchParams.get("id");
      const relations = id === "so-lone"
        ? [{ label: "In experiments", field: "experiment", items: [], emptyText: "Not in any experiment. Germplasm and parent can only be set inside an experiment." }]
        : [{ label: "In experiments", field: "experiment", items: [box("exp-a", "Barley 2025", [{ id: "g-annika", label: "Annika" }]), box("exp-b", "Barley 2026", [])] }];
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: id, actions: ["delete", "link"], deleteRemovesLinks: true, relations }) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openNode({ id: "so-1", type: "scientific_object", label: "Plot 1" }));
    await idle(page);

    const boxes = page.locator("#detailBody .item-box");
    assert.equal(await page.locator("#detailBody .box-row").count(), 2, "a row per experiment");
    assert.equal(await boxes.count(), 1, "the picked one's box");
    assert.match(await boxes.innerText(), /Barley 2025[\s\S]*Germplasm[\s\S]*Annika/);
    assert.doesNotMatch(await boxes.innerText(), /Part of|none/, "empty rows are left out");
    await page.locator(".box-row", { hasText: "Barley 2026" }).click(); // several experiments: a list, the picked one's box under it
    assert.match(await boxes.innerText(), /Barley 2026/);
    assert.doesNotMatch(await boxes.innerText(), /Germplasm/);
    assert.equal(await page.locator("#detailBody .chip-unlink").count(), 0, "no × outside unlink mode");

    await page.locator("#unlinkModeBtn").click();
    await idle(page);
    assert.deepEqual(await page.locator("#detailBody .chip-unlink").evaluateAll((b) => b.map((x) => (x as HTMLElement).dataset.uri)), ["exp-b"], "the picked experiment gets ×, not the chips inside");

    await page.evaluate(() => openNode({ id: "so-lone", type: "scientific_object", label: "Lone" }));
    await idle(page);
    assert.match(await page.locator("#detailBody").innerText(), /Not in any experiment\. Germplasm and parent can only be set inside an experiment\./);
  });
});

test("e2e: no '+ Add' in boxes — germplasm is added through the selection (search -> Link selection); × in unlink mode removes it in THAT experiment", async () => {
  await withServerAndBrowser(async (base, page) => {
    const puts: any[] = [];
    let germ = [{ id: "g-annika", type: "germplasm", label: "Annika" }];
    const detail = () => ({
      uri: "so-1", actions: ["delete", "link"], deleteRemovesLinks: true,
      relations: [{ label: "In experiments", field: "experiment", items: [{
        id: "exp-b", type: "experiment", label: "Barley 2026",
        groups: [{ label: "Germplasm", field: "hasGermplasm", type: "germplasm", addable: true, items: germ }, { label: "Part of", items: [] }],
      }] }],
    });
    await page.route("**/api/germplasm", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([
      { id: "g-annika", type: "germplasm", label: "Annika" }, { id: "g-arild", type: "germplasm", label: "Arild" },
    ]) }));
    await stubSearch(page, () => [{ type: "germplasm", total: 1, items: [{ id: "g-arild", type: "germplasm", label: "Arild" }] }]);
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(detail()) }));
    const links: any[] = [];
    await page.route("**/api/link", (r) => { links.push(JSON.parse(r.request().postData() || "{}")); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, linkedPairs: 1, alreadyLinked: 0 }) }); });
    await page.route("**/api/node", (r) => {
      const b = JSON.parse(r.request().postData() || "{}");
      puts.push(b);
      if (b.unlink) germ = germ.filter((g) => g.id !== b.unlink.uri);
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "so-1", type: "scientific_object", label: "Plot 1", relations: detail().relations }) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openNode({ id: "so-1", type: "scientific_object", label: "Plot 1" }));
    await idle(page);
    assert.equal(await page.locator("#detailBody .box-add").count(), 0, "no second mechanic in the boxes");

    // Select the object (its title), find the germplasm with the search bar, ctrl-click it, then Link selection.
    await page.locator("#selfChip").click();
    await typeSearch(page, "Ari");
    await page.locator("#rowlist .row", { hasText: "Arild" }).click({ modifiers: ["Control"] });
    await idle(page);
    assert.equal(links.length, 0, "picking only selects");
    assert.equal((await page.locator("#linkSelectionBtn").innerText()).trim(), "Set Arild on Plot 1…");
    await page.locator("#linkSelectionBtn").click();
    await idle(page);
    assert.deepEqual(links[0].items.map((i: any) => i.id).sort(), ["g-arild", "so-1"]);

    await page.locator("#unlinkModeBtn").click();
    await idle(page);
    await page.locator("#detailBody .item-box .chip-unlink[data-uri='g-annika']").click();
    await idle(page);
    assert.deepEqual(puts[0], { type: "scientific_object", id: "so-1", experiment: "exp-b", unlink: { field: "hasGermplasm", uri: "g-annika" } });
  });
});

test("e2e: after linking objects into an experiment, the action bar offers their germplasm from other experiments — nothing picked; confirm writes only the pick; Skip writes nothing", async () => {
  await withServerAndBrowser(async (base, page) => {
    const puts: any[] = [];
    const offer = (value: string, label: string, from: string) => ({
      type: "scientific_object", id: "so-1", label: "Plot 1", experiment: "exp-B", experimentLabel: "Barley 2027",
      field: "hasGermplasm", value, valueType: "germplasm", valueLabel: label, from,
    });
    await page.route("**/api/link", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      ok: true, linkedPairs: 1, alreadyLinked: 0, carryOver: [offer("g-annika", "Annika", "Barley 2025"), offer("g-arild", "Arild", "Barley 2026")],
    }) }));
    await page.route("**/api/node", (r) => { puts.push(JSON.parse(r.request().postData() || "{}")); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ relations: [] }) }); });
    await page.goto(base + "/#browse");
    await idle(page);
    const link = () => page.evaluate(() => linkItems([{ type: "experiment", id: "exp-B" }, { type: "scientific_object", id: "so-1" }]));

    await link();
    await idle(page);
    const bar = async () => (await page.locator("#actionbar").innerText()).replace(/\s+/g, " ");
    assert.match(await bar(), /Barley 2027 now has Plot 1, without its germplasm from other experiments\. Copy any over\?/);
    assert.deepEqual((await page.locator("#linkList .linkmenu-items .newmenu-item").allTextContents()).map((t) => t.trim()),
      ["Annika → Plot 1 (from Barley 2025)", "Arild → Plot 1 (from Barley 2026)"]);
    assert.equal(await page.locator(".linkmenu-confirm").count(), 0, "nothing picked, nothing to confirm");
    await page.locator("#linkList .newmenu-item", { hasText: "Arild" }).click();
    assert.equal((await page.locator(".linkmenu-confirm").innerText()).trim(), "Carry over 1");
    await page.locator(".linkmenu-confirm").click();
    await idle(page);
    assert.deepEqual(puts, [{ type: "scientific_object", id: "so-1", experiment: "exp-B", link: { field: "hasGermplasm", uris: ["g-arild"] } }]);
    assert.doesNotMatch(await bar(), /Copy any over/);

    await link();
    await idle(page);
    await page.locator("#carryOverSkipBtn").click();
    await idle(page);
    assert.equal(puts.length, 1, "Skip writes nothing");
    assert.doesNotMatch(await bar(), /Copy any over/);
  });
});

test("e2e: a PHIS name containing HTML is shown as text everywhere (rows, title, chips, boxes, search) — never run", async () => {
  await withServerAndBrowser(async (base, page) => {
    const evil = `<img src=x onerror="window.__pwned=1">Evil`;
    await page.route("**/api/germplasm", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: "g-evil", type: "germplasm", label: evil }]) }));
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      uri: "so-1", actions: ["delete", "link"], deleteRemovesLinks: true,
      relations: [{ label: "In experiments", field: "experiment", items: [{ id: "exp-b", type: "experiment", label: evil,
        groups: [{ label: "Germplasm", field: "hasGermplasm", type: "germplasm", addable: true, items: [{ id: "g-x", type: "germplasm", label: evil }] }] }] }],
    }) }));
    await stubSearch(page, () => [{ type: "germplasm", total: 1, items: [{ id: "g-evil", type: "germplasm", label: evil }] }]);
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openNode({ id: "so-1", type: "scientific_object", label: "Plot 1" }));
    await idle(page);
    await page.locator("#selfChip").click();
    await typeSearch(page, "Ev");
    assert.equal(await page.evaluate(() => (window as any).__pwned), undefined, "no injected handler ran");
    assert.equal(await page.locator("#detailBody img, #actionbar img").count(), 0);
    assert.match(await page.locator("#detailBody .item-box").innerText(), /<img src=x/);
    assert.match(await page.locator("#rowlist").innerText(), /<img src=x/);

    // List rows, the node title and the selection summary too.
    await page.evaluate((l) => openNode({ id: "g-evil", type: "germplasm", label: l }), evil);
    await idle(page);
    await page.locator("#selfChip").click();
    await idle(page);
    await page.evaluate(() => navigateTo([path[0], ROOT.find((r: any) => r.label === "Scientific Information"), { id: "cat-germplasm", type: "category", label: "Germplasm" }]));
    await idle(page);
    assert.match(await page.locator("#rowlist").innerText(), /<img src=x/);
    assert.equal(await page.locator("img").count(), 0, "no <img> anywhere on the page");
    assert.equal(await page.evaluate(() => (window as any).__pwned), undefined);
  });
});

test("e2e: Browse > Data files lists one row per experiment and opens one experiment's files", async () => {
  await withServerAndBrowser(async (base, page) => {
    const asked: string[] = [];
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    await page.route("**/api/datafiles*", (r) => {
      const exp = new URL(r.request().url()).searchParams.get("experiment");
      if (exp) asked.push(exp);
      return r.fulfill(json(exp ? [{ id: "f-1", type: "data_file", label: "a.ply · B1" }, { id: "f-2", type: "data_file", label: "b.xlsx" }]
        : [{ id: "cat-datafiles/exp-1", type: "category", label: "Exp one", hint: "2 files" }, { id: "cat-datafiles/none", type: "category", label: "Not in an experiment", hint: "files with no experiment" }]));
    });
    await page.route("**/api/node-detail?type=data_file*", (r) => r.fulfill(json({ uri: "f-1", actions: [], facts: [{ label: "Kind", value: "raw file (.ply)" }], relations: [], extra: { filename: "a.ply" } })));
    await page.route("**/api/scans/grid*", (r) => r.fulfill(json({ scans: [] })));
    await page.goto(base + "/#browse");
    await idle(page);
    await page.click('.row[data-id="cat-data"] .row-open');
    await page.click('.row[data-id="cat-datafiles"] .row-open');
    await idle(page);
    assert.match(await page.locator("#rowlist").innerText(), /Exp one\s+2 files[\s\S]*Not in an experiment/);
    assert.deepEqual(asked, [], "no experiment's files are read before one is opened");
    await page.click('.row[data-id="cat-datafiles/exp-1"] .row-open');
    await idle(page);
    assert.deepEqual(asked, ["exp-1"]);
    assert.match(await page.locator("#rowlist").innerText(), /a\.ply · B1[\s\S]*b\.xlsx/);
    await page.click('.row[data-id="f-1"] .row-open');
    await idle(page);
    assert.equal((await page.locator("#selfChip").innerText()).trim(), "a.ply", "the file opens on its own page, titled by its name alone (the row adds its object)");
  });
});

test("e2e: an experiment under Browse > Data files shows its 3D scans as a day-by-block grid of pictures; a picture opens that 3D view full screen, and Plant page opens the plant on that scan", async () => {
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    await page.route("**/api/datafiles*", (r) => r.fulfill(json(new URL(r.request().url()).searchParams.get("experiment")
      ? [{ id: "f-x", type: "data_file", label: "notes.xlsx · Block 1" }]
      : [{ id: "cat-datafiles/exp-1", type: "category", label: "Exp one", hint: "7 files" }])));
    const top = (plant: string, name: string, id: string) => ({ plant, name, id, view: "v-" + id });
    await page.route("**/api/scans/grid*", (r) => r.fulfill(json({ scans: [
      { scan: "1_a", scanned: "so-b1", name: "Block 1", date: "2026-01-01T10:00:00Z", tops: [top("so-1", "B1-C1", "t1"), top("so-2", "B1-C2", "t2")] },
      { scan: "2_a", scanned: "so-b1", name: "Block 1", date: "2026-01-02T10:00:00Z", tops: [top("so-1", "B1-C1", "t3"), top("so-2", "B1-C2", "t4")] },
      { scan: "2_b", scanned: "so-b2", name: "Block 2", date: "2026-01-02T10:05:00Z", levels: { Treatment: "15C" }, tops: [top("so-3", "B2-C1", "t5")] },
    ].map((s) => ({ levels: { Treatment: "20C" }, ...s })) })));
    const pictures: string[] = [];
    await page.route("**/api/scans/content*", (r) => { const id = new URL(r.request().url()).searchParams.get("id")!; if (!id.startsWith("v-")) pictures.push(id); return id.startsWith("v-")
      ? r.fulfill({ status: 200, contentType: "application/octet-stream", body: Buffer.alloc(48) }) : r.fulfill({ status: 200, contentType: "image/png", body: png }); });
    await page.route("**/api/open*", (r) => r.fulfill(json({ id: "so-1", type: "scientific_object", label: "B1-C1" })));
    await page.route("**/api/node-detail*", (r) => r.fulfill(json({ uri: "so-1", actions: [], relations: [{ label: "In experiments", field: "experiment", items: [{ id: "exp-1", type: "experiment", label: "Exp one", name: "B1-C1", groups: [] }] }] })));
    await page.route("**/api/photos?**", (r) => r.fulfill(json({ photos: [] })));
    await page.route("**/api/scans?object=*", (r) => r.fulfill(json({ scans: [1, 2].map((d) => ({ scan: d + "_a", date: "2026-01-0" + d + "T10:00:00Z", experiment: "exp-1", scanned: "so-b1", original: "o" + d })) })));
    await page.goto(base + "/#browse");
    await idle(page);
    await page.click('.row[data-id="cat-data"] .row-open');
    await page.click('.row[data-id="cat-datafiles"] .row-open');
    await page.click('.row[data-id="cat-datafiles/exp-1"] .row-open');
    await idle(page);
    assert.deepEqual(await page.locator("#rowlist .row").allInnerTexts().then((t) => t.map((x) => x.split("\n")[0].trim())), ["notes.xlsx · Block 1"], "the list keeps the other files; the scans are in the grid");
    const grid = page.locator("#detailBody .scan-grid");
    await grid.waitFor();
    assert.deepEqual(await grid.locator("thead .scan-blk").allInnerTexts(), ["Block 1", "Block 2"], "the scanned objects across");
    assert.deepEqual(await grid.locator("tbody th").allInnerTexts(), ["2 Jan", "1 Jan"], "days down, newest first");
    assert.match(await grid.locator("tbody tr").nth(1).locator("td").nth(1).innerText(), /not scanned/, "Block 2 was not scanned on 1 Jan");
    assert.equal(await grid.locator("img").count(), 5, "one picture per plant per scan");
    const boxes = await grid.locator("tbody tr").first().locator("td").first().locator(".scan-pic").evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map((r) => ({ top: Math.round(r.top), w: Math.round(r.width) })));
    assert.equal(new Set(boxes.map((b) => b.top)).size, 1, "a scan's plants share one row");
    assert.ok(boxes.every((b) => b.w >= 48), "and are no smaller than 48 px");
    await page.setViewportSize({ width: 560, height: 800 }); // narrow: the pictures shrink and stay in one row under their labels, all the same size
    const narrow = await grid.locator("tbody tr").first().locator("td").first().locator(".scan-pic").evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map((r) => ({ top: Math.round(r.top), w: Math.round(r.width) })));
    assert.equal(new Set(narrow.map((b) => b.top)).size, 1, "still one row");
    const all = await grid.locator(".scan-pic").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().width)));
    assert.equal(new Set(all).size, 1, `every picture the same size, got ${all}`);
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.equal(await page.locator("#detailBody input[type=range]").count(), 0, "no size slider");
    assert.equal(await grid.locator("img").first().evaluate((el) => getComputedStyle(el).objectFit), "contain", "the whole plant, not a square crop");
    await grid.locator("tbody tr").nth(1).locator("td").first().locator('img[alt="B1-C1"]').click();
    const fs = page.locator(".scan-fs");
    await fs.locator(".scan-fs-cap", { hasText: "3 points" }).waitFor();
    assert.match(await fs.locator(".scan-fs-cap").innerText(), /^B1-C1 · 1 Jan 2026/, "the plant and the scan it shows");
    assert.equal(await page.locator("#scanBox").count(), 0, "straight to the 3D view, not the plant's page");
    await fs.getByRole("button", { name: "Close" }).click();
    // Sorting: objects by a factor's level (shown in the heading), days oldest first; remembered in this browser
    await grid.locator("..").locator("..").locator('select[data-sort="objects"]').selectOption("Treatment");
    assert.deepEqual(await page.locator("#detailBody .scan-grid thead th").evaluateAll((ths) => ths.map((th) => [th.querySelector(".scan-blk")?.textContent, th.querySelector("small")?.textContent].filter(Boolean).join(" "))), ["", "Block 2 15C", "Block 1 20C"]);
    await page.locator('#detailBody select[data-sort="days"]').selectOption("oldest");
    assert.deepEqual(await page.locator("#detailBody .scan-grid tbody th").allInnerTexts(), ["1 Jan", "2 Jan"]);
    await page.reload(); // the page comes back where it was
    await page.locator("#detailBody .scan-grid").waitFor();
    assert.deepEqual(await page.locator("#detailBody .scan-grid tbody th").allInnerTexts(), ["1 Jan", "2 Jan"], "the order is remembered");
    await page.locator("#detailBody .scan-grid tbody tr").first().locator("td").nth(1).locator('img[alt="B1-C1"]').click();
    await page.locator(".scan-fs .scan-fs-cap", { hasText: "3 points" }).waitFor();
    await page.locator(".scan-fs").getByRole("button", { name: "Plant page" }).click();
    assert.equal(await page.locator(".scan-fs").count(), 0);
    await page.locator("#scanBox .scan-day").first().waitFor();
    assert.equal(await page.locator('#scanBox .scan-day[aria-pressed="true"]').innerText(), "1 Jan", "the plant opens on the scan that was clicked, not its latest");
  });
});

test("e2e: Browse lists the parts of a variable (entities, characteristics, methods, units), and a factor + a unit offers 'Link selection'", async () => {
  await withServerAndBrowser(async (base, page) => {
    for (const [path, name] of [["entities", "Plant"], ["characteristics", "Height"], ["methods", "3D scan"], ["units", "DegreeCelsius"]]) {
      await page.route(`**/api/${path}`, (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: `${path}-1`, type: path === "entities" ? "entity" : path.slice(0, -1), label: name }]) }));
    }
    await page.goto(base + "/#browse");
    await idle(page);
    for (const [cat, label, name] of [["cat-entities", "Entities", "Plant"], ["cat-characteristics", "Characteristics", "Height"], ["cat-methods", "Methods", "3D scan"], ["cat-units", "Units", "DegreeCelsius"]]) {
      await page.evaluate(([c, l]) => navigateTo([path[0], ROOT.find((r: any) => r.label === "Scientific Information"), { id: c, type: "category", label: l }]), [cat, label]);
      await idle(page);
      assert.match(await page.locator("#rowlist").innerText(), new RegExp(name), `${label} list shows ${name}`);
    }
    await page.evaluate(() => { selection = new Map([["fac-1", { id: "fac-1", type: "factor", label: "Temperature" }], ["unit-1", { id: "unit-1", type: "unit", label: "DegreeCelsius" }]]); renderActionbar(); });
    assert.equal(await page.locator("#linkSelectionBtn").count(), 1, "a factor and a unit can be linked");
  });
});

test("e2e: import review — the factor row says what is reused and which levels are read as numbers; its pencil is a name box with suggestions from PHIS (an existing name is reused, a new one is new and can take a unit, a picked row sends `use`)", async () => {
  await withServerAndBrowser(async (base, page) => {
    const seen: (string | undefined)[] = [];
    const planFor = (edits: any) => {
      const use = edits.factors?.Treatment?.use;
      return {
        instrument: "TraitFinder (HortControl export)",
        experiment: { name: "UiT trial", startDate: "2025-11-25", exists: false },
        germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [],
        factors: [use
          ? { name: "Temperature", levels: ["15", "18"], exists: true, parsed: [["15C", "15"], ["18C", "18"]], newLevels: ["18"], reuse: { uri: "f:temp", name: "Temperature", unit: { id: "u:c", name: "DegreeCelsius" }, levels: ["10", "15"], usedBy: ["Trial A"], auto: false, linked: false } }
          : { name: "Treatment", levels: ["15C", "18C"] }],
        vocabulary: [], variables: { existing: ["NDVI"], missing: [], parts: [] },
        objects: { count: 2, kinds: [{ type: "plant", count: 2 }], sample: [] },
        original: { experiment: { name: "UiT trial", startDate: "2025-11-25" }, germplasm: [], factors: [{ name: "Treatment", levels: ["15C", "18C"] }], variables: ["NDVI"] },
        edits, warnings: [],
      };
    };
    await page.route("**/api/import/plan", (route) => {
      const header = route.request().headers()["x-import-edits"];
      seen.push(header);
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(planFor(header ? JSON.parse(decodeURIComponent(header)) : {})) });
    });
    await page.route("**/api/import/factors", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([
      { id: "f:temp", label: "Temperature", unit: { id: "u:c", name: "DegreeCelsius" }, levels: ["10", "15"] },
      { id: "f:other", label: "Treatment", unit: null, levels: ["control", "drought"] },
    ]) }));
    await page.route("**/api/import/units", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: "u:c", name: "DegreeCelsius" }]) }));
    await page.goto(base);
    await idle(page);
    await page.locator("#importBtn").click();
    await page.locator("#importFile").setInputFiles({ name: "export.zip", mimeType: "application/zip", buffer: Buffer.from("PK") });
    await page.locator("#importRunBtn").waitFor();

    await tab(page, "factors");
    await page.locator('.import-edit[data-edit="factors"]').click();
    await page.locator('.import-editor[data-ready]').waitFor({ state: "attached" });
    const box = page.locator('input[data-factor="Treatment"]:not([data-level])');
    await box.focus();
    await page.locator(".import-suggest div").first().waitFor();
    const suggestions = await page.locator(".import-suggest").innerText();
    assert.match(suggestions, /Treatment — no unit/, "the suggestions follow what is typed");
    assert.doesNotMatch(suggestions, /Temperature/);
    assert.match(suggestions, /New factor “Treatment” \(don't reuse\)/, "an exact name can still make a second factor on purpose");
    assert.match(await page.locator(".import-hint").innerText(), /PHIS has this factor, so it is used: Treatment — no unit/, "an existing name is reused");
    assert.equal(await page.locator('[data-unit-of="Treatment"]').isHidden(), true, "no unit box for a reused factor");
    await box.fill("Temp");
    assert.match(await page.locator(".import-suggest").innerText(), /Temperature — DegreeCelsius \(10, 15\)/);
    await box.fill("Brand new");
    assert.match(await page.locator(".import-hint").innerText(), /A new factor\./);
    await page.locator('[data-unit-of="Treatment"]').fill("DegreeCelsius");
    await page.locator('[data-act="save"]').click();
    await page.locator(".import-edited").waitFor();
    assert.deepEqual(JSON.parse(decodeURIComponent(seen.at(-1)!)), { factors: { Treatment: { name: "Brand new", unit: "u:c" } } }, "a new name with a unit");
    await page.locator('.import-edit[data-edit="factors"]').click();
    await page.locator('.import-editor[data-ready]').waitFor({ state: "attached" });
    await page.locator('input[data-factor="Treatment"]:not([data-level])').fill("Temp");
    await page.locator('.import-suggest div:has-text("Temperature — DegreeCelsius")').click();
    assert.match(await page.locator(".import-hint").innerText(), /Uses the factor in PHIS: Temperature — DegreeCelsius/);
    await page.locator('[data-act="save"]').click();
    await page.waitForFunction(() => /reusing the factor already in PHIS/.test(document.querySelector('[data-section="factors"]')!.textContent!));
    assert.deepEqual(JSON.parse(decodeURIComponent(seen.at(-1)!)), { factors: { Treatment: { use: "f:temp" } } }, "a picked factor is sent as `use`");
    const text = (await page.locator('[data-section="factors"]').innerText()).replace(/\s+/g, " ");
    assert.match(text, /Temperature: reusing the factor already in PHIS \(unit DegreeCelsius\), used by Trial A; adds level 18 to it, which everyone using it will see/);
    assert.match(text, /read as numbers: 15C → 15, 18C → 18/);
  });
});

test("e2e: linking objects + a germplasm asks which experiment (nothing picked) when they're in several, and 'add to one first' when in none — then continues", async () => {
  await withServerAndBrowser(async (base, page) => {
    const posts: any[] = [];
    let objectsPlaced = false;
    await page.route("**/api/experiments", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([
      { id: "exp-a", type: "experiment", label: "Barley 2025" }, { id: "exp-b", type: "experiment", label: "Barley 2026" },
    ]) }));
    await page.route("**/api/link", (r) => {
      const b = JSON.parse(r.request().postData() || "{}");
      posts.push(b);
      const json = (x: unknown) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(x) });
      const ids = b.items.map((i: any) => i.id);
      if (ids.includes("so-lone") && ids.includes("g-annika") && !objectsPlaced) return json({ needsExperiment: { notInAny: [{ id: "so-lone", label: "Lone plot" }] } });
      if (ids.includes("so-lone") && ids.includes("exp-b")) { objectsPlaced = true; return json({ ok: true, linkedPairs: 1, alreadyLinked: 0 }); }
      if (ids.includes("so-two") && !b.experiments) return json({ needsExperiment: { notInAny: [], experiments: [{ id: "exp-a", label: "Barley 2025", objects: 1 }, { id: "exp-b", label: "Barley 2026", objects: 1 }], objects: 1 } });
      return json({ ok: true, linkedPairs: 1, alreadyLinked: 0, touched: b.experiments ?? ["exp-b"] });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    const bar = async () => (await page.locator("#actionbar").innerText()).replace(/\s+/g, " ");
    const rows = async () => (await page.locator("#linkList .linkmenu-items .newmenu-item").allTextContents()).map((t) => t.trim());

    // Several experiments: the list, nothing picked; confirming sends only the pick.
    await page.evaluate(() => linkItems([{ type: "scientific_object", id: "so-two" }, { type: "germplasm", id: "g-annika" }]));
    await idle(page);
    assert.match(await bar(), /Germplasm is kept per experiment, and this one is in several\. Set it in which experiment\(s\)\?/);
    assert.deepEqual(await rows(), ["Barley 2025 · 1 scientific object", "Barley 2026 · 1 scientific object"]);
    assert.equal(await page.locator(".linkmenu-confirm").count(), 0, "nothing picked");
    await page.locator("#linkList .newmenu-item", { hasText: "Barley 2026" }).click();
    assert.equal((await page.locator(".linkmenu-confirm").innerText()).trim(), "Set in 1 experiment");
    await page.locator(".linkmenu-confirm").click();
    await idle(page);
    assert.deepEqual(posts.at(-1).experiments, ["exp-b"]);
    assert.doesNotMatch(await bar(), /which experiment/);

    // In none: add it to an experiment first, then the original link goes through.
    posts.length = 0;
    await page.evaluate(() => linkItems([{ type: "scientific_object", id: "so-lone" }, { type: "germplasm", id: "g-annika" }]));
    await idle(page);
    assert.match(await bar(), /Lone plot isn't in any experiment yet, and germplasm is set per experiment\. Add it to one first\?/);
    await page.locator("#linkList .newmenu-item", { hasText: "Barley 2026" }).click();
    assert.equal((await page.locator(".linkmenu-confirm").innerText()).trim(), "Add to 1 experiment");
    await page.locator(".linkmenu-confirm").click();
    await idle(page);
    assert.deepEqual(posts.map((p) => p.items.map((i: any) => i.id)), [["so-lone", "g-annika"], ["so-lone", "exp-b"], ["so-lone", "g-annika"]]);
    assert.doesNotMatch(await bar(), /any experiment yet/);
  });
});

test("e2e: ctrl-clicking a relation chip adds it to the current selection instead of navigating", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/node-detail*", (route) => {
      const url = new URL(route.request().url());
      const type = url.searchParams.get("type");
      const relations =
        type === "organization"
          ? [{ label: "Facilities", field: "facilities", items: [{ id: "mock-fac-1", type: "facility", label: "Mock Facility" }] }]
          : [];
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: "mock-uri", relations }) });
    });

    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Organizations");
    // Pre-select a real Experiment first — ctrl-clicking the chip below must ADD to this,
    // never replace it (same reasoning as the simulated graph panel's pick behavior).
    await page.locator(".crumb", { hasText: "Graph" }).click(); await openRow(page, "Scientific Organization");
    await idle(page);
    await openRow(page, "Experiments");
    await page.locator("#rowlist .row").first().click();
    await idle(page);
    const preExistingLabel = await page.locator(".selection-summary .selection-names").textContent();

    await page.locator(".crumb", { hasText: "Graph" }).click(); await openRow(page, "Scientific Organization");
    await idle(page);
    await openRow(page, "Organizations");
    await page.locator("#rowlist .row .row-nav").first().click();
    await idle(page);

    await page.locator(".chip[data-openid='mock-fac-1']").click({ modifiers: ["Control"] });
    await idle(page);

    // Stayed put — no navigation happened (the breadcrumb never grew to include the chip).
    const crumbs = await page.locator(".crumb").allTextContents();
    assert.doesNotMatch(crumbs.join(" "), /Mock Facility/);

    // Both the pre-existing pick and the new chip are in the selection (added, not replaced).
    const summary = await page.locator(".selection-summary .selection-names").textContent();
    assert.match(summary ?? "", /Mock Facility/);
    assert.match(summary ?? "", new RegExp(preExistingLabel!.split(",")[0].trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    // Chip itself reflects the selection.
    assert.ok(await page.locator(".chip[data-openid='mock-fac-1']").evaluate((el) => el.classList.contains("selected")));
  });
});

test("e2e: relation chips of a resource's page: Shift+click picks the range, a box picks (Ctrl/Shift adds, Alt removes)", async () => {
  await withServerAndBrowser(async (base, page) => {
    const fac = [1, 2, 3, 4, 5].map((n) => ({ id: `mock-fac-${n}`, type: "facility", label: `Mock Facility ${n}` }));
    await page.route("**/api/node-detail*", (route) => {
      const type = new URL(route.request().url()).searchParams.get("type");
      const relations = type === "organization" ? [{ label: "Facilities", field: "facilities", items: fac }] : [];
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: "mock-uri", relations }) });
    });
    await page.goto(base + "/#browse"); await idle(page);
    await openRow(page, "Scientific Organization"); await openRow(page, "Organizations");
    await page.locator("#rowlist .row .row-nav").first().click(); await idle(page);
    const picked = async () => (await page.evaluate(() => [...selection.keys()].sort())) as string[];
    const chip = (n: number) => page.locator(`.chip[data-openid='mock-fac-${n}']`);
    await chip(2).click({ modifiers: ["Control"] }); await idle(page);
    await chip(4).click({ modifiers: ["Shift"] }); await idle(page);
    assert.deepEqual(await picked(), ["mock-fac-2", "mock-fac-3", "mock-fac-4"], "Shift picks the range from the last Ctrl-clicked chip");
    assert.equal((await page.locator(".crumb").allTextContents()).join(" ").includes("Mock Facility"), false, "and it did not navigate");
    // a box over chips 1-2 replaces; Ctrl adds; Alt removes
    const boxOver = async (a: number, b: number, mods: string[] = []) => {
      const ra = (await chip(a).boundingBox())!, rb = (await chip(b).boundingBox())!;
      const x0 = Math.min(ra.x, rb.x) - 3, x1 = Math.max(ra.x + ra.width, rb.x + rb.width) + 3, y0 = Math.min(ra.y, rb.y) - 5, y1 = Math.max(ra.y + ra.height, rb.y + rb.height) + 5;
      for (const m of mods) await page.keyboard.down(m);
      await page.mouse.move(x1, y1); await page.mouse.down(); await page.mouse.move(x0, y0, { steps: 6 }); await page.mouse.up();
      for (const m of mods) await page.keyboard.up(m);
      await idle(page);
    };
    await boxOver(1, 2);
    assert.deepEqual(await picked(), ["mock-fac-1", "mock-fac-2"], "a box replaces the selection with the chips it touches");
    await boxOver(4, 5, ["Control"]);
    assert.deepEqual(await picked(), ["mock-fac-1", "mock-fac-2", "mock-fac-4", "mock-fac-5"], "Ctrl adds");
    await boxOver(1, 2, ["Alt"]);
    assert.deepEqual(await picked(), ["mock-fac-4", "mock-fac-5"], "Alt removes");
  });
});

test("e2e: unlinking a relation from one side drops the OTHER side's cached detail too, so navigating back shows the change without a full reload", async () => {
  // Regression test for a real bug: unlinkOne only refreshed NODE_DETAIL for the node the
  // unlink button was clicked on, never the other end of the relation — so going back to that
  // other node kept showing the removed link (loadNodeDetail skips fetching anything already
  // cached) until the whole page was reloaded.
  await withServerAndBrowser(async (base, page) => {
    let parentId: string | null = null;
    let parentFetchCount = 0;
    await page.route("**/api/node-detail*", (route) => {
      const url = new URL(route.request().url());
      const id = url.searchParams.get("id")!;
      if (id === "mock-child-uri") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            uri: id,
            relations: [{ label: "Parent organizations", field: "parents", items: [{ id: parentId, type: "organization", label: "Mock Parent Org" }] }],
          }),
        });
      }
      parentId = id;
      parentFetchCount++;
      // First time through, the parent still has the child. After the unlink (which happens
      // from the child's own detail pane), a real refetch would no longer include it.
      const relations = parentFetchCount === 1
        ? [{ label: "Child organizations", field: "children", items: [{ id: "mock-child-uri", type: "organization", label: "Mock Child Org" }] }]
        : [];
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: id, relations }) });
    });
    await page.route("**/api/node", (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ id: "mock-child-uri", type: "organization", label: "Mock Child Org", relations: [] }),
      });
    });

    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Organizations");
    await page.locator("#rowlist .row .row-nav").first().click();
    await idle(page);
    assert.match(await page.locator("#detailBody").textContent() ?? "", /Mock Child Org/);

    // Follow the child relation, then unlink the parent from the child's own detail pane.
    await page.locator(".chip[data-openid='mock-child-uri']").click();
    await idle(page);
    assert.match(await page.locator("#detailBody").textContent() ?? "", /Mock Parent Org/);
    await page.locator("#deleteNodeBtn").click();
    await idle(page);
    await page.locator(".chip-unlink").click();
    await idle(page);

    // Navigate back to the parent — its cache must have been dropped by the unlink above.
    await page.locator(".crumb", { hasText: "Organizations" }).click();
    await idle(page);
    await page.locator("#rowlist .row .row-nav").first().click();
    await idle(page);

    assert.equal(parentFetchCount, 2, "expected the parent's detail to be refetched, not served from a stale cache");
    assert.doesNotMatch(await page.locator("#detailBody").textContent() ?? "", /Mock Child Org/);
  });
});

test("e2e: a site down to its LAST organization can't unlink it — the unlink view offers deleting the site instead, naming every link it removes", async () => {
  // A site can't exist without an organization (OpenSILEX refuses the unlink), so without this
  // the site was undeletable: Delete routed to unlink mode, and unlink mode could never finish.
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/node-detail*", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          uri: "mock-site",
          relations: [
            { label: "Organizations", field: "organizations", items: [{ id: "mock-org", type: "organization", label: "Mock Only Org" }] },
            { label: "Facilities", field: "facilities", items: [{ id: "mock-fac", type: "facility", label: "Mock Fac" }] },
          ],
        }),
      })
    );
    let deleted: string | null = null;
    await page.route("**/api/node?*", (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      deleted = new URL(route.request().url()).searchParams.get("id");
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    });
    let confirmText = "";
    page.on("dialog", (d) => { confirmText = d.message(); d.accept(); });

    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Sites");
    await page.locator("#rowlist .row .row-nav").first().click();
    await idle(page);
    await page.locator("#deleteNodeBtn").click();
    await idle(page);

    // Only the facility is unlinkable; the last org has no × and the banner says why.
    assert.equal(await page.locator(".chip-unlink").count(), 1);
    assert.equal(await page.locator(".chip[data-openid='mock-org'] .chip-unlink").count(), 0);
    assert.match((await page.locator(".unlink-intro").textContent()) ?? "", /must belong to at least one organization.*Mock Only Org/s);

    await page.locator("#forceDeleteBtn").click();
    await idle(page);
    assert.match(confirmText, /Mock Only Org/);
    assert.match(confirmText, /Mock Fac/);
    assert.ok(deleted, "expected a real DELETE, not another redirect into unlink mode");
    assert.match((await page.locator("#toast").textContent()) ?? "", /Deleted/);
  });
});

test("e2e: '+ New' → experiment from a selected organization opens a form (not a name prompt) and posts its fields", async () => {
  await withServerAndBrowser(async (base, page) => {
    let capturedBody: any = null;
    await page.route("**/api/create", (route) => {
      capturedBody = route.request().postDataJSON();
      return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "phis:id/experiment/mock", type: "experiment", label: "Mock Exp" }) });
    });
    let sawPrompt = false;
    page.on("dialog", (d) => { sawPrompt = true; d.dismiss(); });

    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Organizations");
    await page.locator("#rowlist .row").first().click();
    await idle(page);
    await page.locator("#newBtn").click();
    await page.locator("#newList .newmenu-item", { hasText: "experiment" }).click();

    const form = page.locator("dialog.create-dialog");
    await form.waitFor({ state: "visible" });
    // Required fields are enforced by the browser: Create with an empty form does nothing.
    await form.locator("button[value=ok]").click();
    assert.equal(capturedBody, null);
    await form.locator("input[name=name]").fill("Mock Exp");
    await form.locator("input[name=objective]").fill("Test objective");
    await form.locator("input[name=start_date]").fill("2026-10-01");
    await form.locator("button[value=ok]").click();
    await idle(page);

    assert.equal(sawPrompt, false, "experiment must use the form, not prompt()");
    assert.equal(capturedBody.type, "experiment");
    assert.equal(capturedBody.name, "Mock Exp");
    assert.deepEqual(capturedBody.fields, { objective: "Test objective", start_date: "2026-10-01" });
    assert.equal(capturedBody.links.length, 1);
    assert.equal(capturedBody.links[0].type, "organization");
    assert.equal(await page.locator("dialog.create-dialog").count(), 0, "form removed after submit");
  });
});

test("e2e: '+ New' → scientific object from ONE selected experiment: form has a Type dropdown from OpenSILEX's classes, posts experiment + rdf_type", async () => {
  await withServerAndBrowser(async (base, page) => {
    let capturedBody: any = null;
    await page.route("**/api/create", (route) => {
      capturedBody = route.request().postDataJSON();
      return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "phis:id/so/mock", type: "scientific_object", label: "Mock Plant" }) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Experiments");
    await page.locator("#rowlist .row").first().click();
    await idle(page);
    await page.locator("#newBtn").click();
    await page.locator("#newList .newmenu-item", { hasText: "scientific object" }).click();

    const form = page.locator("dialog.create-dialog");
    await form.waitFor({ state: "visible" });
    // Real options, from the real /api/scientific-object-types (read-only).
    const optionCount = await form.locator("select[name=rdf_type] option").count();
    assert.ok(optionCount > 1, "dropdown should list OpenSILEX's scientific-object classes");
    // A REAL mouse press on the select must not be swallowed (the page-wide marquee mousedown
    // handler used to preventDefault it, so the native dropdown never opened — selectOption()
    // alone doesn't catch that). A swallowed mousedown also never focuses the control.
    const box = (await form.locator("select[name=rdf_type]").boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement)?.getAttribute("name")), "rdf_type", "pressing the select must focus it");
    await form.locator("input[name=name]").fill("Mock Plant");
    const value = await form.locator("select[name=rdf_type] option").nth(1).getAttribute("value");
    await form.locator("select[name=rdf_type]").selectOption(value!);
    await form.locator("button[value=ok]").click();
    await idle(page);

    assert.equal(capturedBody.type, "scientific_object");
    assert.deepEqual(capturedBody.fields, { rdf_type: value });
    assert.equal(capturedBody.links.length, 1);
    assert.equal(capturedBody.links[0].type, "experiment");
  });
});

test("e2e: the selection pane's '+ New' menu stays inside the window: when the pane is tall it opens upward, so every item can be reached", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Experiments");
    await page.locator("#rowlist .row").first().click();
    await idle(page);
    // The pane is sticky, so a menu hanging below its button can't be scrolled into view; a long selection list pushes the button down (as 20+ picks do).
    await page.evaluate(() => { (document.querySelector("#selectionPane .sel-list") as HTMLElement).style.minHeight = "330px"; });
    await page.locator("#newBtn").click();
    await page.locator("#newMenu.open").waitFor();
    const fit = await page.evaluate(() => [...document.querySelectorAll("#newList .newmenu-item")].map((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }));
    assert.ok(fit.length > 1 && fit.every(Boolean), `every menu item is inside the window: ${fit}`);
    await page.locator("#newList .newmenu-item", { hasText: "scientific object" }).click(); // reachable by a real click
    await page.locator("dialog.create-dialog").waitFor({ state: "visible" });
  });
});

test("e2e: '+ New' → scientific object with TWO experiments selected creates it in both (one form, both links posted)", async () => {
  await withServerAndBrowser(async (base, page) => {
    let capturedBody: any = null;
    await page.route("**/api/create", (route) => {
      capturedBody = route.request().postDataJSON();
      return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "phis:id/so/mock", type: "scientific_object", label: "Mock Plant" }) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Experiments");
    await page.locator("#rowlist .row").nth(0).click();
    await page.locator("#rowlist .row").nth(1).click({ modifiers: ["Control"] });
    await idle(page);
    await page.locator("#newBtn").click();
    await page.locator("#newList .newmenu-item", { hasText: "scientific object" }).click();
    const form = page.locator("dialog.create-dialog");
    await form.waitFor({ state: "visible" });
    await form.locator("input[name=name]").fill("Mock Plant");
    const value = await form.locator("select[name=rdf_type] option").nth(1).getAttribute("value");
    await form.locator("select[name=rdf_type]").selectOption(value!);
    await form.locator("button[value=ok]").click();
    await idle(page);
    assert.equal(capturedBody.links.length, 2);
    assert.ok(capturedBody.links.every((l: any) => l.type === "experiment"));
  });
});

test("e2e: the Scientific Objects page shows a collapsible 'How scientific objects work' box, and remembers it open", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Information");
    await openRow(page, "Scientific Objects");
    const box = page.locator("details.type-info");
    assert.match((await box.locator("summary").textContent()) ?? "", /How scientific objects work/);
    assert.equal(await box.evaluate((d: HTMLDetailsElement) => d.open), false, "collapsed by default");
    await box.locator("summary").click();
    assert.match((await box.textContent()) ?? "", /is kept separately, so a change in one experiment never alters another/);
    await idle(page); // "toggle" fires async — let it be stored before reloading

    await page.evaluate(() => syncUrl());
    await page.reload(); // the address brings the page back to the same place
    await idle(page);
    await page.locator("details.type-info").waitFor();
    assert.equal(await page.locator("details.type-info").evaluate((d: HTMLDetailsElement) => d.open), true, "open state remembered");
  });
});

test("e2e: opening a real experiment shows its relations as chips with Rename and Delete", async () => {
  // Hits the real backend + real OpenSILEX read path (no mock) — read-only, nothing clicked.
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Experiments");
    await page.locator("#rowlist .row .row-nav").first().click();
    await idle(page);

    const actions = await page.evaluate(() => NODE_DETAIL[path[path.length - 1].id]?.actions);
    assert.deepEqual(actions, ["rename", "delete", "link"]);
    assert.equal(await page.locator("#renameNodeBtn").count(), 1);
    assert.equal(await page.locator("#deleteNodeBtn").count(), 1);
  });
});

test("e2e: deleting an experiment that holds scientific objects: one counted card, one click, no typing", async () => {
  await withServerAndBrowser(async (base, page) => {
    const calls: string[] = [];
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      uri: "x", actions: ["rename", "delete", "link"], deleteRemovesLinks: true,
      relations: [{ label: "Scientific objects", field: "scientific_object", blocksDelete: true, items: [{ id: "so-1", type: "scientific_object", label: "Plant" }] }],
    }) }));
    await page.route("**/api/experiment-delete**", (r) => {
      const req = r.request();
      if (req.method() === "GET") return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ name: "Trial – 2025", objects: 24, trays: 4, shared: 1, values: 1200, factors: 1, provenances: [], notes: 1 }) });
      calls.push("DELETE name=" + new URL(req.url()).searchParams.get("name"));
      return r.fulfill({ status: 200, contentType: "application/x-ndjson", body: JSON.stringify({ result: { name: "Trial – 2025", deleted: 23, removed: 1, factors: 1, kept: [] } }) + "\n" });
    });
    page.on("dialog", (d) => { calls.push("DIALOG " + d.type()); d.accept(); });

    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Experiments");
    await page.locator("#rowlist .row .row-nav").first().click();
    await idle(page);
    await page.locator("#deleteNodeBtn").click();
    await idle(page);

    const card = page.locator(".del-card");
    await page.waitForFunction(() => /will be deleted for good/.test(document.getElementById("delCardBody")!.textContent!));
    assert.equal(await card.locator("#deleteEverythingBtn").isDisabled(), true, "the counts are in, but the word is not typed yet");
    await card.locator("#wordInput").fill("delet");
    assert.equal(await card.locator("#deleteEverythingBtn").isDisabled(), true, "part of the word is not the word");
    const text = (await card.textContent()) ?? "";
    assert.match(text, /24 scientific objects.*1,200 measured values.*1 factor.*1 annotation.*also in other experiments/s);
    await card.locator("#wordInput").fill("delete");
    await card.locator("#deleteEverythingBtn:not([disabled])").click();
    await idle(page);
    assert.deepEqual(calls, ["DELETE name=Trial – 2025"], "the name comes from the preview; no prompt or confirm");
  });
});

test("e2e: an experiment reads Rename - Unlink - Delete; Unlink removes objects one by one (x) or all at once, after a confirm", async () => {
  await withServerAndBrowser(async (base, page) => {
    const puts: string[] = [];
    const objs = ["so-1", "so-2", "so-3"];
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      uri: "x", actions: ["rename", "delete", "link"], deleteRemovesLinks: true,
      relations: objs.length ? [{ label: "Scientific objects", field: "scientific_object", blocksDelete: true, items: objs.map((id) => ({ id, type: "scientific_object", label: id })) }] : [],
    }) }));
    await page.route("**/api/node", (r) => {
      if (r.request().method() !== "PUT") return r.fallback();
      puts.push(r.request().postDataJSON().unlink.uri);
      objs.splice(objs.indexOf(puts[puts.length - 1]), 1);
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ relations: objs.length ? [{ label: "Scientific objects", field: "scientific_object", blocksDelete: true, items: objs.map((id) => ({ id, type: "scientific_object", label: id })) }] : [] }) });
    });
    const confirms: string[] = [];
    page.on("dialog", (d) => { confirms.push(d.message()); d.accept(); });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Experiments");
    await page.locator("#rowlist .row .row-nav").first().click();
    await idle(page);
    const labels = await page.locator(".node-title-row .btn").allTextContents();
    assert.deepEqual(labels.map((t) => t.trim()), ["Show in graph", "Rename", "Unlink…", "Delete…"]);
    await page.locator("#unlinkModeBtn").click();
    await idle(page);
    await page.locator(".chip[data-openid='so-1'] .chip-unlink").click();
    await idle(page);
    assert.deepEqual(puts, ["so-1"]);
    assert.equal(await page.locator("#unlinkAllBtn").isDisabled(), true, "Unlink all waits for its word");
    await page.locator("#wordInput").fill("UNLINK");
    await page.locator("#unlinkAllBtn").click();
    await idle(page);
    assert.deepEqual(confirms, [], "typing the word replaces the confirm dialog");
    assert.deepEqual(puts, ["so-1", "so-2", "so-3"]);
  });
});

test("e2e: a type whose Delete takes its links along (e.g. scientific object) gets an 'Unlink…' button — the only way to take it out of one experiment", async () => {
  await withServerAndBrowser(async (base, page) => {
    let unlinked: any = null;
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      uri: "x", actions: ["delete", "link"], deleteRemovesLinks: true,
      relations: [{ label: "Experiments", field: "experiment", items: [{ id: "exp-a", type: "experiment", label: "Exp A" }, { id: "exp-b", type: "experiment", label: "Exp B" }] }],
    }) }));
    await page.route("**/api/node", (r) => {
      if (r.request().method() !== "PUT") return r.fallback();
      unlinked = r.request().postDataJSON().unlink;
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ relations: [{ label: "Experiments", field: "experiment", items: [{ id: "exp-b", type: "experiment", label: "Exp B" }] }] }) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Organizations");
    await page.locator("#rowlist .row .row-nav").first().click(); // any node — detail is mocked
    await idle(page);

    assert.match((await page.locator("#deleteNodeBtn").textContent()) ?? "", /^Delete$/, "Delete itself goes straight to a confirm");
    await page.locator("#unlinkModeBtn").click();
    await idle(page);
    assert.match((await page.locator(".unlink-intro-text").textContent()) ?? "", /remove any link below/);
    await page.locator(".chip[data-openid='exp-a'] .chip-unlink").click();
    await idle(page);
    assert.deepEqual(unlinked, { field: "experiment", uri: "exp-a" });
    assert.doesNotMatch((await page.locator("#detailBody").textContent()) ?? "", /Exp A/);
  });
});

test("e2e: the open node's own title is a selectable chip — plain click selects only it, ctrl toggles it", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: "x", relations: [] }) }));
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Organizations");
    const rows = page.locator("#rowlist .row");
    const otherId = await rows.nth(1).getAttribute("data-id");
    await rows.nth(0).locator(".row-nav").click(); // navigate INTO org 0: it leaves the row list
    await idle(page);
    const openId = await page.evaluate(() => path[path.length - 1].id);
    // Pre-select some other org, as if picked up elsewhere.
    await page.evaluate((id) => selection.set(id, findItemById(id)), otherId);

    const self = page.locator("#selfChip");
    await self.click({ modifiers: ["Control"] });
    await idle(page);
    let ids = await page.evaluate(() => [...selection.keys()]);
    assert.deepEqual(new Set(ids), new Set([otherId, openId]), "ctrl adds without touching the rest");
    assert.match((await page.locator("#selfChip").getAttribute("class")) ?? "", /selected/);

    await page.locator("#selfChip").click({ modifiers: ["Control"] });
    await idle(page);
    ids = await page.evaluate(() => [...selection.keys()]);
    assert.deepEqual(ids, [otherId], "ctrl again removes only itself");

    await page.locator("#selfChip").click();
    await idle(page);
    ids = await page.evaluate(() => [...selection.keys()]);
    assert.deepEqual(ids, [openId], "plain click replaces the selection with just this node");
  });
});

test("e2e: opening a node from the selection TREE (local detail) fetches its relations instead of showing 'No connections found'", async () => {
  await withServerAndBrowser(async (base, page) => {
    let fetched = 0;
    await page.route("**/api/node-detail*", (r) => {
      fetched++;
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: "x", relations: [
        { label: "Child organizations", items: [{ id: "mock-child", type: "organization", label: "Mock Child" }] }] }) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Organizations");
    await page.locator("#rowlist .row").first().click();
    await idle(page);
    // The tree is always visible along the bottom now — no switch.
    await page.locator("#treeArea .row .row-nav").last().click(); // the tree row's open arrow
    await idle(page);

    assert.equal(fetched, 1);
    assert.match((await page.locator("#detailBody").textContent()) ?? "", /Mock Child/);
  });
});

test("e2e: selecting two existing, different-typed adjacent nodes offers \"Link selection\", which calls /api/link", async () => {
  // POST /api/link is intercepted — same reasoning as the other creation/mutation tests above.
  await withServerAndBrowser(async (base, page) => {
    let capturedBody: unknown = null;
    await page.route("**/api/link", (route) => {
      capturedBody = route.request().postDataJSON();
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, linkedPairs: 1 }) });
    });

    await page.goto(base + "/#browse");
    await idle(page);

    // Select one real Organization.
    await openRow(page, "Scientific Organization");
    await openRow(page, "Organizations");
    await page.locator("#rowlist .row").first().click();
    await idle(page);

    // No link button yet — only one node selected.
    assert.equal(await page.locator("#linkSelectionBtn").count(), 0);

    // Ctrl-click one real Facility in too — organization and facility are adjacent.
    await page.locator(".crumb", { hasText: "Graph" }).click(); await openRow(page, "Scientific Organization");
    await idle(page);
    await openRow(page, "Facilities");
    await page.locator("#rowlist .row").first().click({ modifiers: ["Control"] });
    await idle(page);

    const linkBtn = page.locator("#linkSelectionBtn");
    await linkBtn.waitFor({ state: "visible" });
    await linkBtn.click();
    await idle(page);

    assert.ok(capturedBody, "expected POST /api/link to fire");
    const { items } = capturedBody as { items: { type: string }[] };
    assert.deepEqual(new Set(items.map((i) => i.type)), new Set(["organization", "facility"]));
    assert.match((await page.locator("#toast").textContent()) ?? "", /Linked 1 relation\b/);
  });
});

test("e2e: two of a type WITHOUT parent/child (facilities) offer no \"Link selection\" and say why; two organizations open the ranking list", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Facilities");
    await page.locator("#rowlist .row").nth(0).click();
    await idle(page);
    await page.locator("#rowlist .row").nth(1).click({ modifiers: ["Control"] });
    await idle(page);
    assert.equal(await page.locator("#linkSelectionBtn").count(), 0);
    assert.match(await page.locator("#actionbar .link-why").innerText(), /Two facilities can't be linked to each other/);

    await page.locator(".crumb", { hasText: "Graph" }).click(); await openRow(page, "Scientific Organization");
    await openRow(page, "Organizations");
    await page.locator("#rowlist .row").nth(0).click();
    await page.locator("#rowlist .row").nth(1).click({ modifiers: ["Control"] });
    await idle(page);
    await page.locator("#linkSelectionBtn").click();
    await page.locator(".ranking-modal").waitFor({ state: "visible" });
    assert.equal(await page.locator('.ranking-zone[data-zone="children"] .ranking-row').count(), 1, "the first selected is the anchor, the other its child");
  });
});

test("e2e: Link selection with 3 objects: flexible anchor — 'make anchor' swaps, then one drag gives three levels in one round", async () => {
  await withServerAndBrowser(async (base, page) => {
    const posts: any[] = [];
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: "x", actions: ["delete", "link"], relations: [] }) }));
    await page.route("**/api/parent", (r) => {
      const b = JSON.parse(r.request().postData() || "{}");
      posts.push(b);
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, linkedPairs: 2, written: b.pairs.map((p: any) => ({ ...p, experiments: ["Wheat 2025"], only: true })) }) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => {
      for (const it of [{ id: "plant", label: "Plant A" }, { id: "row", label: "Row 1" }, { id: "field", label: "Field East" }]) selection.set(it.id, { ...it, type: "scientific_object" });
      refreshLeftPane(); renderActionbar();
    });
    await page.locator("#linkSelectionBtn").click();
    await page.locator(".ranking-modal").waitFor({ state: "visible" });
    assert.match(await page.locator(".ranking-anchor").innerText(), /Plant A/, "first selected starts as the anchor");

    await page.locator(".ranking-row", { hasText: "Row 1" }).locator(".make-anchor").click();
    assert.match(await page.locator(".ranking-anchor").innerText(), /Row 1/);
    const zone = (z: string) => page.locator(`.ranking-zone[data-zone="${z}"] .ranking-row`).allTextContents().then((t) => t.map((x) => x.replace("make anchor", "").trim()).sort());
    assert.deepEqual(await zone("children"), ["Field East", "Plant A"], "the old anchor dropped in as a child");

    await page.evaluate(() => {
      const dt = new DataTransfer();
      const source = [...document.querySelectorAll(".ranking-row")].find((r) => r.textContent!.includes("Field East")) as HTMLElement;
      const target = document.querySelector('.ranking-zone[data-zone="parents"]') as HTMLElement;
      source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: dt }));
      target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
      target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    await page.locator("#rankingConfirm").click();
    await idle(page);
    assert.deepEqual(posts[0].pairs.map((p: any) => `${p.child}<${p.parent}`).sort(), ["plant<row", "row<field"], "Field East > Row 1 > Plant A in one round");
  });
});

test("e2e: Unlink selection names every link in a confirm before removing; cancelling writes nothing", async () => {
  await withServerAndBrowser(async (base, page) => {
    const posts: any[] = [];
    await page.route("**/api/unlink", (r) => {
      const b = JSON.parse(r.request().postData() || "{}");
      posts.push(b);
      const body = b.confirm ? { removed: ["Plant B is part of Row 2 in Wheat 2026"], touched: ["exp"] } : { links: ["Plant B is part of Row 2 in Wheat 2026"] };
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => {
      selection.set("plant-b", { id: "plant-b", type: "scientific_object", label: "Plant B" });
      selection.set("row-2", { id: "row-2", type: "scientific_object", label: "Row 2" });
      refreshLeftPane(); renderActionbar();
    });
    await page.locator("#unlinkSelectionBtn").click();
    const dlg = page.locator("dialog.create-dialog");
    await dlg.waitFor();
    assert.match((await dlg.textContent()) ?? "", /Remove this link\?\s*Plant B is part of Row 2 in Wheat 2026/);
    await dlg.getByRole("button", { name: "Cancel" }).click();
    await idle(page);
    assert.equal(posts.filter((p) => p.confirm).length, 0, "cancelled: nothing removed");

    await page.locator("#unlinkSelectionBtn").click();
    await dlg.getByRole("button", { name: "Remove link" }).click();
    await idle(page);
    assert.equal(posts.filter((p) => p.confirm).length, 1);
    assert.match((await page.locator("#toast").textContent()) ?? "", /Removed: Plant B is part of Row 2 in Wheat 2026/);
  });
});

test("e2e: a selection with something that fits nothing else offers no \"Link selection\" and names it", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => {
      selection.set("so-1", { id: "so-1", type: "scientific_object", label: "Plot 1" });
      selection.set("g-1", { id: "g-1", type: "germplasm", label: "Annika" });
      selection.set("prj-1", { id: "prj-1", type: "project", label: "Big project" });
      refreshLeftPane(); renderActionbar();
    });
    assert.equal(await page.locator("#linkSelectionBtn").count(), 0);
    assert.match(await page.locator("#actionbar .link-why").innerText(), /Big project \(project\) can't be linked to anything else selected/);
  });
});

test("e2e: selecting several facilities plus one organization offers \"Link selection\" and sends every item", async () => {
  await withServerAndBrowser(async (base, page) => {
    let capturedBody: unknown = null;
    await page.route("**/api/link", (route) => {
      capturedBody = route.request().postDataJSON();
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, linkedPairs: 3 }) });
    });

    await page.goto(base + "/#browse");
    await idle(page);

    await openRow(page, "Scientific Organization");
    await openRow(page, "Facilities");
    await page.locator("#rowlist .row").nth(0).click();
    await idle(page);
    await page.locator("#rowlist .row").nth(1).click({ modifiers: ["Control"] });
    await idle(page);
    await page.locator("#rowlist .row").nth(2).click({ modifiers: ["Control"] });
    await idle(page);

    await page.locator(".crumb", { hasText: "Graph" }).click(); await openRow(page, "Scientific Organization");
    await idle(page);
    await openRow(page, "Organizations");
    await page.locator("#rowlist .row").first().click({ modifiers: ["Control"] });
    await idle(page);

    const linkBtn = page.locator("#linkSelectionBtn");
    await linkBtn.waitFor({ state: "visible" });
    await linkBtn.click();
    await idle(page);

    const { items } = capturedBody as { items: { type: string }[] };
    assert.equal(items.length, 4);
    assert.equal(items.filter((i) => i.type === "facility").length, 3);
    assert.equal(items.filter((i) => i.type === "organization").length, 1);
    assert.match((await page.locator("#toast").textContent()) ?? "", /Linked 3 relations\b/);
  });
});


test("e2e: picker popover (an app question) follows the same click/ctrl rules as every list — plain click REPLACES, ctrl toggles", async () => {
  await withServerAndBrowser(async (base, page) => {
    const offer = (value: string, label: string) => ({
      type: "scientific_object", id: "so-1", label: "Plot 1", experiment: "exp-B", experimentLabel: "Barley 2027",
      field: "hasGermplasm", value, valueType: "germplasm", valueLabel: label, from: "Barley 2025",
    });
    await page.route("**/api/link", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      ok: true, linkedPairs: 1, alreadyLinked: 0, carryOver: [offer("g-a", "Annika"), offer("g-b", "Arild"), offer("g-c", "Brage")],
    }) }));
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => linkItems([{ type: "experiment", id: "exp-B" }, { type: "scientific_object", id: "so-1" }]));
    await idle(page);
    const rows = page.locator("#linkList .linkmenu-items .newmenu-item");
    const picked = () => page.locator("#linkList .linkmenu-items .newmenu-item.selected").count();
    await rows.nth(0).click();
    await rows.nth(1).click();
    assert.equal(await picked(), 1, "plain click replaces");
    await rows.nth(2).click({ modifiers: ["Control"] });
    assert.equal(await picked(), 2, "ctrl adds");
    await rows.nth(1).click({ modifiers: ["Control"] });
    assert.equal(await picked(), 1, "ctrl removes");
    assert.equal((await page.locator(".linkmenu-confirm").innerText()).trim(), "Carry over 1");
  });
});

test("e2e: one organization selected + more ctrl-clicked in the list -> Link selection opens the ranking modal instead of linking blindly", async () => {
  await withServerAndBrowser(async (base, page) => {
    const putCalls: { type: string; id: string; link: { field: string; uris: string[] } }[] = [];
    await page.route("**/api/node", (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      putCalls.push(route.request().postDataJSON());
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "x", type: "organization", label: "x" }) });
    });

    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Organizations");
    await page.locator("#rowlist .row").first().click();
    await idle(page);

    // More organizations join the selection with ctrl-click — the same rule as everywhere.
    await page.locator("#rowlist .row").nth(1).click({ modifiers: ["Control"] });
    await page.locator("#rowlist .row").nth(2).click({ modifiers: ["Control"] });
    await idle(page);
    await page.locator("#linkSelectionBtn").click(); // three organizations selected -> ranking
    await idle(page);

    // Same-type parent/child opens the ranking modal instead of linking blindly — no PUT yet.
    assert.equal(putCalls.length, 0);
    await page.locator(".ranking-modal").waitFor({ state: "visible" });
    assert.equal(await page.locator('.ranking-zone[data-zone="children"] .ranking-row').count(), 2);
    assert.equal(await page.locator('.ranking-zone[data-zone="parents"] .ranking-row').count(), 0);

    // Drag one row from Children up into Parents. Playwright's locator.dragTo() simulates
    // mouse movement, which isn't reliable for native HTML5 drag-and-drop in headless
    // Chromium — dispatch the real DragEvents (with a real DataTransfer) directly instead.
    await page.evaluate(() => {
      const dt = new DataTransfer();
      const source = document.querySelector('.ranking-zone[data-zone="children"] .ranking-row') as HTMLElement;
      const target = document.querySelector('.ranking-zone[data-zone="parents"]') as HTMLElement;
      source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: dt }));
      target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
      target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
      source.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: dt }));
    });
    await idle(page);
    assert.equal(await page.locator('.ranking-zone[data-zone="parents"] .ranking-row').count(), 1);
    assert.equal(await page.locator('.ranking-zone[data-zone="children"] .ranking-row').count(), 1);

    await page.locator("#rankingConfirm").click();
    await idle(page);

    // One batched PUT to the anchor for the parent, one PUT to the remaining org (as owner of
    // its own `parents`) for the child — two calls, two different owners.
    assert.equal(putCalls.length, 2);
    const anchorCall = putCalls.find((c) => c.link.uris.length === 1 && c.link.field === "parents");
    assert.ok(anchorCall);
    assert.match((await page.locator("#toast").textContent()) ?? "", /Ranked 2 organizations/);
    assert.equal(await page.locator("#linkRankingOverlay").evaluate((el) => el.classList.contains("open")), false);
  });
});

test("e2e: one object selected + other objects added -> Link selection -> the ranking modal with ONE parent slot (a second drop swaps it out) -> /api/parent pairs; asks which experiment when needed", async () => {
  await withServerAndBrowser(async (base, page) => {
    const posts: any[] = [];
    await page.route("**/api/scientific-objects", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([
      { id: "plot", type: "scientific_object", label: "Plot 1" }, { id: "block-a", type: "scientific_object", label: "Block A" },
      { id: "block-b", type: "scientific_object", label: "Block B" }, { id: "plant", type: "scientific_object", label: "Plant 1" },
    ]) }));
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: "x", actions: ["delete", "link"], relations: [] }) }));
    await page.route("**/api/parent", (r) => {
      const b = JSON.parse(r.request().postData() || "{}");
      posts.push(b);
      const body = b.experiments ? { ok: true, linkedPairs: 2, touched: b.experiments, written: b.pairs.slice(0, 2).map((p: any) => ({ ...p, experiments: ["Barley 2026"], only: false })) }
        : { needsExperiment: { notInAny: [], experiments: [{ id: "exp-a", label: "Barley 2025", objects: 2 }, { id: "exp-b", label: "Barley 2026", objects: 1 }], objects: 2 } };
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Information");
    await openRow(page, "Scientific Objects");
    await page.locator("#rowlist .row", { hasText: "Plot 1" }).click();
    await idle(page);

    for (const name of ["Block A", "Block B", "Plant 1"]) await page.locator("#rowlist .row", { hasText: name }).click({ modifiers: ["Control"] });
    await page.locator("#linkSelectionBtn").click();
    await page.locator(".ranking-modal").waitFor({ state: "visible" });
    assert.match(await page.locator(".ranking-hint").innerText(), /if Plot 1 is part of it.*one parent at most/s);
    assert.match(await page.locator('.ranking-zone[data-zone="parents"] .ranking-zone-label').innerText(), /^Plot 1 is part of \(0\)$/i);

    const drag = (label: string) => page.evaluate((l) => {
      const dt = new DataTransfer();
      const source = [...document.querySelectorAll(".ranking-row")].find((r) => r.textContent!.includes(l)) as HTMLElement;
      const target = document.querySelector('.ranking-zone[data-zone="parents"]') as HTMLElement;
      source.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: dt }));
      target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
      target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    }, label);
    await drag("Block A");
    await drag("Block B");
    await idle(page);
    const zone = (z: string) => page.locator(`.ranking-zone[data-zone="${z}"] .ranking-row`).allTextContents().then((t) => t.map((x) => x.replace("make anchor", "").trim()).sort());
    assert.deepEqual(await zone("parents"), ["Block B"], "Block B swapped Block A out");
    assert.deepEqual(await zone("children"), ["Block A", "Plant 1"]);

    await page.locator("#rankingConfirm").click();
    await idle(page);
    assert.equal(posts[0].type, "scientific_object");
    assert.deepEqual(posts[0].pairs.map((p: any) => `${p.child}<${p.parent}`).sort(), ["block-a<plot", "plant<plot", "plot<block-b"]);
    assert.match((await page.locator("#actionbar").innerText()).replace(/\s+/g, " "), /“Part of” is kept per experiment, and these are in several\. Set it in which experiment\(s\)\?/);
    await page.locator("#linkList .newmenu-item", { hasText: "Barley 2026" }).click();
    await page.locator(".linkmenu-confirm").click();
    await idle(page);
    assert.deepEqual(posts[1].experiments, ["exp-b"]);
    assert.match((await page.locator("#toast").textContent()) ?? "", /Set what 2 scientific objects are part of: .* in .* \(Barley 2026\)/);
  });
});

test("e2e: Delete on an object with a location history explains why and points to PHIS instead of a confirm; OK closes it", async () => {
  await withServerAndBrowser(async (base, page) => {
    let dialogs = 0;
    page.on("dialog", (d) => { dialogs++; d.dismiss(); });
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      uri: "so-geo", actions: ["delete", "link"], deleteRemovesLinks: true, relations: [],
      deleteBlocked: "has a location history in PHIS (where it was placed, and when). Delete it in PHIS instead — its location history is under Events and Positions.",
    }) }));
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openNode({ id: "so-geo", type: "scientific_object", label: "Geo plot" }));
    await idle(page);
    await page.locator("#deleteNodeBtn").click();
    await idle(page);
    assert.equal(dialogs, 0, "no confirm");
    assert.match(await page.locator("#detailBody .unlink-intro").innerText(), /CAN'T DELETE HERE — Geo plot has a location history in PHIS.*Events and Positions/s);
    await page.locator("#deleteBlockedOkBtn").click();
    assert.equal(await page.locator("#detailBody .unlink-intro").count(), 0);
  });
});

test("e2e: after setting germplasm on a plot (Link selection), the action bar offers the objects that are part of it (nothing picked); confirming writes only the picked ones", async () => {
  await withServerAndBrowser(async (base, page) => {
    const puts: any[] = [];
    const kid = (id: string, label: string) => ({
      type: "scientific_object", id, label, experiment: "exp-b", experimentLabel: "Barley 2026",
      field: "hasGermplasm", value: "g-annika", valueType: "germplasm", valueLabel: "Annika", from: "Plot 1", parent: "plot",
    });
    const detail = { uri: "plot", actions: ["delete", "link"], deleteRemovesLinks: true, relations: [{ label: "In experiments", field: "experiment", items: [{
      id: "exp-b", type: "experiment", label: "Barley 2026",
      groups: [{ label: "Germplasm", field: "hasGermplasm", type: "germplasm", addable: true, items: [] }, { label: "Part of", items: [] }] }] }] };
    await page.route("**/api/germplasm", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: "g-annika", type: "germplasm", label: "Annika" }]) }));
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(detail) }));
    await page.route("**/api/link", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      ok: true, linkedPairs: 1, alreadyLinked: 0, childOffer: [kid("plant-1", "Plant 1"), kid("plant-2", "Plant 2")],
      written: [{ id: "plot", values: ["g-annika"], experiments: ["Barley 2026"], only: true }],
    }) }));
    await page.route("**/api/node", (r) => {
      puts.push(JSON.parse(r.request().postData() || "{}"));
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ relations: detail.relations }) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => {
      selection.set("plot", { id: "plot", type: "scientific_object", label: "Plot 1" });
      selection.set("g-annika", { id: "g-annika", type: "germplasm", label: "Annika" });
      refreshLeftPane(); renderActionbar();
    });
    await page.locator("#linkSelectionBtn").click();
    await idle(page);

    assert.match((await page.locator("#actionbar").innerText()).replace(/\s+/g, " "), /Plot 1 has 2 scientific objects that are part of it in Barley 2026, without this germplasm\. Also set it on them\?/);
    assert.deepEqual((await page.locator("#linkList .linkmenu-items .newmenu-item").allTextContents()).map((t) => t.trim()), ["Annika → Plant 1", "Annika → Plant 2"]);
    assert.equal(await page.locator(".linkmenu-confirm").count(), 0, "nothing picked");
    await page.locator("#linkList .newmenu-item", { hasText: "Plant 2" }).click();
    assert.equal((await page.locator(".linkmenu-confirm").innerText()).trim(), "Set on 1");
    await page.locator(".linkmenu-confirm").click();
    await idle(page);
    assert.deepEqual(puts, [{ type: "scientific_object", id: "plant-2", experiment: "exp-b", link: { field: "hasGermplasm", uris: ["g-annika"] } }]);
  });
});

test("e2e: objects + germplasm selected: the button says what it will write, and the message says what went where (incl. 'the only experiment')", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/scientific-objects", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([
      { id: "plot-1", type: "scientific_object", label: "Plot 1" }, { id: "plot-3", type: "scientific_object", label: "Plot 3" },
    ]) }));
    await page.route("**/api/germplasm", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: "g-annika", type: "germplasm", label: "Annika" }]) }));
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: "x", actions: ["link"], relations: [] }) }));
    await page.route("**/api/link", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      ok: true, linkedPairs: 2, alreadyLinked: 0,
      written: [{ id: "plot-1", values: ["g-annika"], experiments: ["Barley 2026"], only: true }, { id: "plot-3", values: ["g-annika"], experiments: ["Barley 2026"], only: true }],
    }) }));
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => {
      for (const it of [{ id: "plot-1", type: "scientific_object", label: "Plot 1" }, { id: "plot-3", type: "scientific_object", label: "Plot 3" }, { id: "g-annika", type: "germplasm", label: "Annika" }]) selection.set(it.id, it);
      renderActionbar();
    });
    assert.equal((await page.locator("#linkSelectionBtn").innerText()).trim(), "Set Annika on 2 scientific objects…", "a leftover Plot 1 shows up as '2' before clicking");
    await page.locator("#linkSelectionBtn").click();
    await idle(page);
    assert.equal((await page.locator("#toast").textContent())?.trim(), "Annika set on Plot 1 and Plot 3 in Barley 2026 — the only experiment they're in");
  });
});

test("e2e: the picker popover (an app question) closes via its own × button, not just an outside click", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/link", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      ok: true, linkedPairs: 1, alreadyLinked: 0, carryOver: [{ type: "scientific_object", id: "so-1", label: "Plot 1", experiment: "exp-B",
        experimentLabel: "Barley 2027", field: "hasGermplasm", value: "g-a", valueType: "germplasm", valueLabel: "Annika", from: "Barley 2025" }],
    }) }));
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => linkItems([{ type: "experiment", id: "exp-B" }, { type: "scientific_object", id: "so-1" }]));
    await idle(page);
    assert.ok(await page.locator("#linkMenu").evaluate((el) => el.classList.contains("open")));
    await page.locator("#linkMenuClose").click();
    await idle(page);
    assert.equal(await page.locator("#linkMenu").evaluate((el) => el.classList.contains("open")), false);
  });
});

test("e2e: Tabular Data (deliberately unwired) shows honest empty state, not fake data", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Data");
    await openRow(page, "Tabular Data");

    const text = await page.locator("#rowlist").textContent();
    assert.match(text ?? "", /Measured values aren't listed on their own/, "honest, and says where the values are");
    assert.doesNotMatch(text ?? "", /Nothing here yet/);
  });
});

test("e2e: 'Import from an instrument…' uploads the ZIP as-is and shows the plan in PHIS terms — warnings first, species not pre-picked, nothing written", async () => {
  await withServerAndBrowser(async (base, page) => {
    let uploaded = 0;
    await page.route("**/api/import/plan", (route) => {
      uploaded = route.request().postDataBuffer()?.length ?? 0;
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
        instrument: "TraitFinder (PlantEye)",
        experiment: { name: "PBar1x4 – TraitFinder – 2025-10-22", startDate: "2025-10-22", exists: false },
        germplasm: { existing: [{ name: "Olve", id: "g:olve" }], missing: ["Tiril", "<b>Bad</b>"], ambiguous: [], codes: [{ name: "Olve", code: "G5" }] },
        speciesOptions: [{ id: "agrovoc:barley", label: "barley" }],
        factors: [{ name: "Replicate", levels: ["1", "2"] }],
        vocabulary: [{ uri: "x#Tray", label: "the object type Tray" }, { uri: "x#pos", label: "the plant property Position in tray" }],
        objects: { count: 4, kinds: [{ type: "tray", count: 1 }, { type: "plant", count: 3 }], sample: [{ name: "PB001", rdfType: "vocabulary:Plant", germplasm: "Olve", factors: { Replicate: "1" }, parent: "Tray 31", place: "Tray 31, position 1" }] }, places: { count: 3 },
        variables: { existing: ["Plant Height Max"], missing: ["NDVI Average", "Leaf inclination", "A", "B"], parts: [
          { kind: "entities", name: "Plant" }, { kind: "characteristics", name: "c1" }, { kind: "characteristics", name: "c2" }, { kind: "characteristics", name: "c3" }, { kind: "characteristics", name: "c4" },
          { kind: "units", name: "Unitless" }, { kind: "units", name: "SquareMillimeterPerSquareMillimeter", symbol: "mm²/mm²" },
        ] },
        variableGroups: [{ name: "NDVI distribution", variables: 6, exists: false }, { name: "Hue distribution", variables: 6, exists: true, newMembers: 2 }],
        warnings: ["On 2025-10-29 the sheet disagrees."],
      }) });
    });
    await page.goto(base);
    await idle(page);
    await page.locator("#importBtn").click();
    await page.locator("#importFile").setInputFiles({ name: "export.zip", mimeType: "application/zip", buffer: Buffer.from("PK-fake-zip") });
    await page.locator(".import-tab").first().waitFor();
    assert.equal(uploaded, 11, "the file goes up unchanged");
    const text = (await page.locator("#importPlan").evaluate((el) => { el.classList.remove("import-tabbed"); const t = (el as HTMLElement).innerText; el.classList.add("import-tabbed"); return t; })).replace(/\s+/g, " "); // every step at once: the tabs only hide
    assert.match(text, /Recognised as TraitFinder \(PlantEye\)\. On 2025-10-29 the sheet disagrees\. Vocabulary/, "the warning comes before the plan");
    assert.match(text, /Adds the object type Tray and the plant property Position in tray\. Done once; later imports reuse them\./);
    assert.match(text, /Codes set: 1 \(Olve = G5\)/);
    assert.match(text, /Already in PHIS, reused: 1 \(Olve\) New: 2 \(Tiril, <b>Bad<\/b>\)/, "names from the file are shown as text");
    assert.match(text, /Replicate: 2 levels \(1, 2\)/);
    assert.match(text, /Scientific objects.* New: 4 \(1 tray and 3 plants\) \(e\.g\. PB001: Olve, Replicate 1, at Tray 31, position 1\)/);
    assert.match(text, /Where they stand won't be recorded: no device is chosen/);
    assert.match(text, /Variables.* Already in PHIS, reused: 1 \(Plant Height Max\) New: 4 \(NDVI Average, Leaf inclination, A, B\) Also adds what they're made of: the entity Plant, 4 characteristics and the units Unitless and SquareMillimeterPerSquareMillimeter \(mm²\/mm²\)\./);
    assert.match(text, /Nothing has been written to PHIS yet\./);
    assert.match(text, /Variable groups \(a histogram's bins together\): New: 1 \(NDVI distribution\) Existing groups that get more variables: 1 \(Hue distribution\)/);
    assert.match((await page.locator("#importRunBtn").innerText()).trim(), /1 variable group\b/, "the button names the groups it creates");
    assert.equal(await page.locator("#importSpecies").inputValue(), "", "no species chosen for the user");
    await page.locator("#mainnav a", { hasText: "Overview" }).click(); // leaving the page ends the session
    await page.waitForFunction(() => document.body.dataset.view === "overview");
    assert.equal(await page.locator("#importPlan").count(), 0);
  });
});

test("e2e: import confirm — the button names what it creates, waits for a species, then reports and opens the new experiment on its own path", async () => {
  await withServerAndBrowser(async (base, page) => {
    let runUrl = "";
    let imported = false;
    const exp = { id: "phis:id/experiment/new-import", type: "experiment", label: "PBar1x4 – TraitFinder – 2025-10-22" };
    await page.route("**/api/experiments", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(imported ? [exp] : []) }));
    await page.route("**/api/import/plan", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      instrument: "TraitFinder (PlantEye)",
      experiment: { name: exp.label, startDate: "2025-10-22", exists: false },
      germplasm: { existing: [], missing: ["Tiril"], ambiguous: [], codes: [] },
      speciesOptions: [{ id: "agrovoc:barley", label: "barley" }],
      factors: [{ name: "Replicate", levels: ["1"] }],
      vocabulary: [],
      variables: { existing: [], missing: ["NDVI Average"], parts: [] },
      objects: { count: 3, kinds: [{ type: "plant", count: 3 }], sample: [] },
      warnings: [],
    }) }));
    await page.route("**/api/import/run**", (route) => {
      runUrl = route.request().url();
      imported = true;
      return route.fulfill({ status: 200, contentType: "application/x-ndjson", body: [{ progress: { step: "Created the experiment", done: 1, total: 6 } }, { result: { experiment: exp, created: { germplasm: 1, factors: 1, objects: 3, variables: 1, values: 1200 } } }].map((l) => JSON.stringify(l)).join("\n") + "\n" });
    });
    await page.route("**/api/node-detail**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: exp.id, actions: [], relations: [] }) }));
    await page.goto(base);
    await idle(page);
    await page.locator("#importBtn").click();
    await page.locator("#importFile").setInputFiles({ name: "export.zip", mimeType: "application/zip", buffer: Buffer.from("PK") });
    const btn = page.locator("#importRunBtn");
    await btn.waitFor();
    assert.equal((await btn.innerText()).trim(), "Create 1 experiment, 1 germplasm, 1 factor, 3 scientific objects and 1 variable");
    assert.equal(await btn.isDisabled(), true, "no species yet");
    await page.locator("#importSpecies").selectOption("agrovoc:barley");
    await btn.click();
    await page.locator("#importOpenBtn").waitFor();
    assert.match(runUrl, /\/api\/import\/run\?species=agrovoc%3Abarley&runId=[\w-]+$/);
    assert.match((await page.locator("#importFooter").innerText()).replace(/\s+/g, " "), /Created PBar1x4 – TraitFinder – 2025-10-22 with 3 scientific objects, 1 factor and 1 new germplasm; it also created 1 variable and wrote 1,200 measured values\./);
    await page.evaluate(() => { document.body.style.minHeight = "4000px"; window.scrollTo(0, 1500); }); // a long review leaves the page scrolled down
    await page.locator("#importOpenBtn").click();
    await idle(page);
    assert.equal(await page.locator("#importOverlay.open").count(), 0);
    const crumbs = (await page.locator(".crumb").allTextContents()).map((c) => c.trim());
    assert.deepEqual(crumbs, ["Graph", "Scientific Organization", "Experiments", exp.label], "lands on its canonical path, the list reloaded");
    assert.equal(await page.evaluate(() => window.scrollY), 0, "Browse opens at the top, not scrolled down to the graph");
  });
});

test("e2e: import review — a species PHIS lacks can be added by name: the option opens a name box, the button waits for the name, the run carries newSpecies", async () => {
  await withServerAndBrowser(async (base, page) => {
    let runUrl = "";
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/api/import/plan", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      instrument: "TraitFinder (HortControl export)",
      experiment: { name: "Trial – TraitFinder – 2025-11-25", startDate: "2025-11-25", exists: false },
      germplasm: { existing: [], missing: ["Bean"], ambiguous: [], codes: [] },
      speciesOptions: [{ id: "agrovoc:barley", label: "barley" }],
      factors: [], vocabulary: [], variables: { existing: [], missing: [], parts: [] },
      objects: { count: 0, kinds: [], sample: [] }, warnings: [],
    }) }));
    await page.route("**/api/import/run**", (route) => {
      runUrl = route.request().url();
      return route.fulfill({ status: 200, contentType: "application/x-ndjson", body: JSON.stringify({ result: { experiment: { id: "phis:id/experiment/x", type: "experiment", label: "Trial" }, created: { species: 1, germplasm: 1, factors: 0, objects: 0, variables: 0, values: 0 } } }) + "\n" });
    });
    await page.goto(base);
    await idle(page);
    await page.locator("#importBtn").click();
    await page.locator("#importFile").setInputFiles({ name: "export.zip", mimeType: "application/zip", buffer: Buffer.from("PK") });
    const btn = page.locator("#importRunBtn");
    await btn.waitFor();
    const box = page.locator("#importNewSpecies");
    assert.equal(await box.isHidden(), true, "no name box until the user says the species is not listed");
    await page.locator("#importSpecies").selectOption("__new__");
    assert.equal(await box.isVisible(), true);
    assert.equal(await btn.isDisabled(), true, "waits for a name");
    await box.fill("  Bean ");
    assert.equal(await btn.isDisabled(), false);
    await btn.click();
    await page.locator("#importOpenBtn").waitFor();
    assert.match(runUrl, /\/api\/import\/run\?newSpecies=Bean&runId=[\w-]+$/, "trimmed, and no species uri");
    assert.deepEqual(errors, []);
  });
});

test("e2e: a distribution (a variable group of histogram bins) is picked like a variable and charted as stacked bars: a bar per scan per group, then a bar per plant for one scan", async () => {
  await withServerAndBrowser(async (base, page) => {
    const bins = [{ id: "b1", label: "-1 – 0.3", lo: -1, hi: 0.3 }, { id: "b2", label: "0.3 – 1", lo: 0.3, hi: 1 }];
    let asked = "";
    await page.route("**/api/experiment-distribution*", (r) => {
      asked = r.request().url();
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
        group: { id: "vg-n", name: "NDVI distribution" }, bins,
        columns: [{ key: "2025-10-22", times: ["12:00"] }, { key: "2025-10-29", times: ["12:00"] }],
        plants: [{ id: "so-p1", values: [[30, 70], [20, 80]] }, { id: "so-p2", values: [[40, 60], [10, 90]] }, { id: "so-p3", values: [[50, 50], null] }],
      }) });
    });
    await openStructuredExperiment(page, base, null, { ...STRUCT, distributions: [{ id: "vg-n", label: "NDVI distribution", bins }] });
    await page.locator("#detailBody .var-pick").click();
    await page.locator("dialog.var-picker .vp-item", { hasText: "NDVI distribution" }).click();
    await page.keyboard.press("Escape");
    await page.locator("dialog.var-picker").waitFor({ state: "detached" });
    await idle(page);
    const chip = page.locator("#detailBody .chip", { hasText: "NDVI distribution" });
    assert.match(await chip.innerText(), /2 bins/, "chosen in the picker, it shows on the Overview with its number of bins");
    await chip.click({ modifiers: ["Control"] });
    await page.locator('button.dtab[data-dtab="plants"]').click();
    await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
    await page.locator("#showGridBtn").click();
    const grid = page.locator("#chartGrid");
    await grid.locator(".d-chart").first().waitFor();
    assert.match(asked, /experiment=exp-1&group=vg-n/);
    assert.equal(await grid.locator("#gridOverlay").count(), 0, "line-chart options don't apply");
    assert.deepEqual((await grid.locator(".d-legend span:not(.d-note)").allInnerTexts()).map((t) => t.trim()), ["-1 – 0.3", "0.3 – 1"], "the legend names the ranges in order");
    assert.equal(await grid.locator(".d-chart").count(), 2, "one chart per level of the picked factor");
    assert.equal(await grid.locator(".d-chart").first().locator(".d-col").count(), 2, "a bar per scan");
    assert.equal(await grid.locator(".d-chart").nth(1).locator(".d-col").count(), 1, "the group's only plant has no histogram at the second scan");
    assert.equal(await grid.locator("#distDay").inputValue(), "1", "the one-scan view starts at the last scan");
    assert.equal(await grid.locator(".d-chart").first().locator(".d-bg").count(), 1, "the scan shown below is marked in the chart above");
    assert.equal(await grid.locator(".d-chart").first().locator(".d-col.on").getAttribute("data-col"), "1");
    assert.equal(await grid.locator(".d-day-chart").first().locator("rect").count(), 4, "two plants x two ranges");
    await grid.locator(".d-chart").first().locator('.d-col[data-col="0"]').dispatchEvent("click");
    assert.equal(await grid.locator("#distDay").inputValue(), "0", "clicking a scan's bar shows that scan per plant");
    assert.equal(await grid.locator(".d-day-chart").nth(1).locator("rect").count(), 2, "the single plant has a histogram at the first scan");
    await grid.locator(".d-day-chart").first().locator(".d-plant").first().dispatchEvent("click");
    const one = page.locator("#chartDetail");
    await one.waitFor();
    assert.equal(await one.locator(".d-col").count(), 2, "a bar per scan");
    assert.equal(await one.locator("tbody tr").count(), 2, "a row per scan");
    assert.match(await one.locator("tbody tr").first().textContent() ?? "", /30\.0 %.*70\.0 %/, "its shares per range");
    await one.locator("tbody tr").nth(1).click();
    assert.equal(await one.locator(".d-col.on").getAttribute("data-col"), "1", "a row picks its scan in the chart");
    await one.locator('th[data-b="0"]').click();
    assert.equal(await one.locator('rect[data-b="1"]').first().evaluate((el) => (el as SVGElement).style.opacity), "0.18", "the other ranges fade");
    await one.locator('th[data-b="0"]').click();
    await one.locator(".g-day").click();
    assert.equal(await grid.locator("#distDay").inputValue(), "1", "the picked scan is shown for all plants");
    await grid.locator(".d-day-chart").first().locator(".d-plant").first().dispatchEvent("click");
    await one.waitFor();
    await one.locator(".g-close").click();
    const left = (sel: string) => grid.locator(sel).first().evaluate((el) => el.getBoundingClientRect().left);
    assert.equal(Math.round(await left(".d-day .g-row-charts")), Math.round(await left(".g-row-charts")), "the one-scan charts line up with the charts above");
    const close = await grid.locator("#gridClose").boundingBox(), dlgBox = await grid.boundingBox();
    assert.ok(close && dlgBox && close.x + close.width > dlgBox.x + dlgBox.width - 60 && close.y < dlgBox.y + 60, "Close sits in the top right corner");
  });
});

test("e2e: import review (Marius 2026-11-15) — the objects tile says what it counts (plants and blocks), a name PHIS refuses is flagged under Factors with the way forward and stops the import before any write", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/import/plan", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      instrument: "PlantEye system (HortControl export)", experiment: { name: "Trial", startDate: "2025-11-25", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [],
      factors: [{ name: "Treatment", levels: ["water", "standard-fertilizer"] }], invalidNames: [{ kind: "level", name: "standard-fertilizer", factor: "Treatment", suggestion: "standard_fertilizer" }],
      vocabulary: [], variables: { existing: [], missing: [], parts: [] }, objects: { count: 36, kinds: [{ type: "plot", count: 4 }, { type: "plant", count: 32 }], sample: [] }, warnings: [],
    }) }));
    await page.goto(base);
    await idle(page);
    await page.locator("#importBtn").click();
    await page.locator("#importFile").setInputFiles({ name: "export.zip", mimeType: "application/zip", buffer: Buffer.from("PK") });
    await page.locator(".import-tab").first().waitFor();
    await tab(page, "objects");
    const objects = (await page.locator('[data-section="objects"]').innerText()).replace(/\s+/g, " ");
    assert.match(objects, /New: 36 \(4 plots and 32 plants/, "32 plants + 4 blocks, not a bare 36");
    await tab(page, "factors");
    const factors = (await page.locator('[data-section="factors"]').innerText()).replace(/\s+/g, " ");
    assert.match(factors, /A level of Treatment standard-fertilizer can't be created: PHIS doesn't accept - \+ = < > \? \/ \* & in a name\. Use ✎ Edit to change it, for example to standard_fertilizer\./);
    assert.match(await page.locator("#importFooter").innerText(), /Can't import this yet: a factor or level name has a character PHIS doesn't accept \(see Factors\)\. Nothing has been written to PHIS\./);
    assert.equal(await page.locator("#importRunBtn").count(), 0, "no import button while a name is refused");
  });
});

test("e2e: a file dropped on the import dialog is read like a chosen one — a CSV goes up with its name, a ZIP as a ZIP", async () => {
  await withServerAndBrowser(async (base, page) => {
    const seen: { type: string; name: string | undefined; size: number }[] = [];
    await page.route("**/api/import/plan", (route) => {
      const h = route.request().headers();
      seen.push({ type: h["content-type"], name: h["x-file-name"], size: route.request().postDataBuffer()?.length ?? 0 });
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
        instrument: "TraitFinder (HortControl export)", experiment: { name: "Trial", startDate: "2025-11-25", exists: true },
        germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
        variables: { existing: [], missing: [], parts: [] }, objects: { count: 0, kinds: [], sample: [] }, warnings: [],
      }) });
    });
    await page.goto(base);
    await idle(page);
    await page.locator("#importBtn").click();
    await page.locator("#importDrop").waitFor();
    const drop = (name: string, type: string, text: string) => page.evaluate(({ name, type, text }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([text], name, { type }));
      const zone = document.getElementById("importDrop")!;
      zone.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
      zone.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
    }, { name, type, text });
    await drop("Trial_TraitFinder_20260108_PlantEye.csv", "text/csv", "unit,timestamp\n");
    await page.locator(".import-tab").first().waitFor();
    await drop("export.zip", "application/zip", "PK-fake");
    await idle(page);
    assert.deepEqual(seen, [
      { type: "text/csv", name: "Trial_TraitFinder_20260108_PlantEye.csv", size: 15 },
      { type: "application/zip", name: undefined, size: 7 },
    ]);
  });
});

test("e2e: the review of an import into an existing experiment names what it fills in, including the block and the column in it", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/import/plan", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      instrument: "TraitFinder (HortControl export)", experiment: { name: "Trial", startDate: "2025-11-25", exists: true },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: [], missing: [], parts: [] },
      objects: { count: 0, existing: 3, kinds: [], sample: [], fills: { count: 2, what: { block: 2, germplasm: 1, levels: 2 } }, conflicts: { count: 0, examples: [] } },
      warnings: [],
    }) }));
    await page.goto(base);
    await idle(page);
    await page.locator("#importBtn").click();
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("unit\n") });
    await page.locator(".import-tab").first().waitFor();
    await tab(page, "objects");
    const text = (await page.locator("#importPlan").innerText()).replace(/\s+/g, " ");
    assert.match(text, /fills in what 2 of them lack: block \(2\), germplasm \(1\) and factor levels \(2\)/);
    assert.deepEqual([await page.locator('.import-section[data-section="germplasm"]').isVisible(), await page.locator('.import-section[data-section="objects"]').isVisible()], [false, true]);
  });
});

test("e2e: import review — where the objects stand follows the device: recorded in the facility the picked device stands in, and a plain reason when it can't be", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/import/plan", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      instrument: "TraitFinder (HortControl export)", experiment: { name: "Trial", startDate: "2025-11-25", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: [], missing: [], parts: [] },
      objects: { count: 5, kinds: [{ type: "plot", count: 2 }, { type: "plant", count: 3 }], sample: [] }, places: { count: 3 },
      options: { devices: [{ id: "d1", label: "UiT-TraitFinder", facility: { id: "f1", name: "HOLT_PT_G" } }, { id: "d2", label: "Nikon Z6III" }], persons: [], groups: [], matchedDevice: "d1", matchedBecause: "TraitFinder" },
      warnings: [],
    }) }));
    await page.goto(base);
    await idle(page);
    await page.locator("#importBtn").click();
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("unit\n") });
    await tab(page, "objects");
    await page.locator("#importPlaces p").waitFor();
    const places = async () => (await page.locator("#importPlaces").innerText()).replace(/\s+/g, " ");
    assert.match(await places(), /Where they stand: 3 objects are recorded in HOLT_PT_G, the facility the device stands in/);
    await tab(page, "choices");
    await page.locator("#importDevice .import-chip button").click();
    await idle(page); // the page re-renders from the change; reading at once sometimes saw the old text (flaked in CI)
    assert.match(await places(), /won't be recorded: no device is chosen/);
    await page.locator("#importDeviceAdd").fill("Nikon Z6III");
    await page.locator("#importDeviceAdd").evaluate((el) => el.dispatchEvent(new Event("change")));
    await idle(page);
    assert.match(await places(), /won't be recorded: none of the chosen devices stands in a facility in PHIS/);
  });
});

test("e2e: import review — objects that already stand in the same place are reused by default and say so; unchecking asks for a new plan (reuseObjects: false), and changing the device asks for one too (devices)", async () => {
  await withServerAndBrowser(async (base, page) => {
    const seen: any[] = [];
    const planFor = (edits: any) => ({
      instrument: "TraitFinder (HortControl export)", experiment: { name: "Trial", startDate: "2025-11-25", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: [], missing: [], parts: [] },
      objects: edits.reuseObjects === false
        ? { count: 5, kinds: [{ type: "plot", count: 2 }, { type: "plant", count: 3 }], sample: [], reuse: { count: 0, kinds: [], ambiguous: [], off: true } }
        : { count: 3, kinds: [{ type: "plot", count: 1 }, { type: "plant", count: 2 }], sample: [], reuse: { count: 2, kinds: [{ type: "plot", count: 1 }, { type: "plant", count: 1 }], ambiguous: ["B2-C2"], off: false } },
      places: { count: 3, facility: { id: "f1", name: "HOLT_PT_G" } },
      options: { devices: [{ id: "d1", label: "UiT-TraitFinder", facility: { id: "f1", name: "HOLT_PT_G" } }, { id: "d2", label: "Nikon Z6III" }], persons: [], groups: [], matchedDevice: "d1", matchedBecause: "TraitFinder" },
      edits, warnings: [],
    });
    await page.route("**/api/import/plan", (route) => {
      const header = route.request().headers()["x-import-edits"];
      const edits = header ? JSON.parse(decodeURIComponent(header)) : {};
      seen.push(edits);
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(planFor(edits)) });
    });
    await page.goto(base);
    await idle(page);
    await page.locator("#importBtn").click();
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("unit\n") });
    await tab(page, "objects");
    await page.locator("#importReuseBox").waitFor();
    const box = async () => (await page.locator("#importReuseBox").innerText()).replace(/\s+/g, " ");
    assert.match(await box(), /Already in PHIS, standing in the same place: 2 \(1 plot and 1 plant\)\. They join this experiment as the same objects/);
    assert.match(await box(), /1 place holds more than one matching object \(B2-C2\); new ones are made\./);
    assert.equal(await page.locator("#importReuse").isChecked(), true);
    await page.locator("#importReuse").uncheck();
    await page.locator("#importReuse:not(:checked)").waitFor();
    await idle(page);
    assert.deepEqual(seen.at(-1), { reuseObjects: false });
    assert.match(await page.locator('[data-section="objects"]').innerText(), /New: 5/);
    assert.equal(await page.locator("#importReuse").isChecked(), false, "still offered, so it can be switched back on");
    await tab(page, "choices");
    await page.locator("#importDevice .import-chip button").click();
    await page.waitForFunction(() => document.querySelector("#importPlaces")?.textContent?.includes("no device is chosen"));
    await idle(page);
    assert.deepEqual(seen.at(-1), { reuseObjects: false, devices: [] }, "the picked devices travel with the plan request");
  });
});

test("e2e: the import review preselects the general provenance, can name a new one, and asks for a device per sensor only when there are several", async () => {
  await withServerAndBrowser(async (base, page) => {
    let cfg: { count: number; sensors: string[]; matched: string | undefined; reuse?: boolean } = { count: 12, sensors: ["A"], matched: "prov:pe" };
    const planUrls: string[] = [], runUrls: string[] = [];
    let hold: Promise<void> | null = null;
    let fail: { status: number; contentType: string; body: string } | null = null, refuse = false;
    let runHold: Promise<void> | null = null;
    const planEdits: any[] = [], scriptErrors: string[] = [];
    // This test stubs a 500 too, and the browser logs it by itself; any other console error still fails.
    page.removeAllListeners("console");
    page.on("console", (msg) => { if (msg.type() === "error" && !/^Failed to load resource: the server responded with a status of (409|500)/.test(msg.text())) scriptErrors.push(msg.text()); });
    const plan = (sensorsChosen: number, edits: any = {}) => ({
      original: { experiment: { name: "Trial", startDate: "2025-11-25" }, germplasm: [], factors: [], variables: [] }, edits,
      instrument: "TraitFinder (PlantEye)", experiment: { name: edits.experiment?.name ?? "Trial", startDate: "2025-11-25", exists: true },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: ["NDVI"], missing: [], parts: [] }, objects: { count: 0, kinds: [], sample: [], existing: 3, fills: { count: 0, what: { block: 0, germplasm: 0, levels: 0 } }, conflicts: { count: 0, examples: [] } },
      ...(cfg.reuse ? { objects: { count: 1, kinds: [{ type: "plant", count: 1 }], sample: [], reuse: { count: 1, kinds: [{ type: "plant", count: 1 }], ambiguous: [], off: edits.reuseObjects === false } } } : {}),
      measurements: { count: sensorsChosen === 2 ? 8 : cfg.count, objects: 3, variables: 1, days: 1, first: "2025-11-25", last: "2025-11-25", skipped: { empty: 0, notNumbers: { count: 0, examples: [] }, contradictions: { count: 0, examples: [] } } },
      options: { devices: [{ id: "d1", label: "PlantEye 1" }, { id: "d2", label: "PlantEye 2" }], persons: [{ id: "p1", label: "Kari" }], groups: [] },
      provenance: { options: [{ id: "prov:other", label: "Other" }, ...(cfg.matched ? [{ id: cfg.matched, label: "PlantEye_Parameters" }] : [])], ...(cfg.matched ? { matched: cfg.matched } : {}), defaultName: "PlantEye_Parameters" },
      sensors: cfg.sensors, warnings: [],
    });
    await page.route("**/api/import/plan**", async (route) => {
      planUrls.push(route.request().url());
      const header = route.request().headers()["x-import-edits"];
      const edits = header ? JSON.parse(decodeURIComponent(header)) : {};
      planEdits.push(edits);
      const answer = fail ?? { status: 200, contentType: "application/json", body: JSON.stringify(plan(new URL(route.request().url()).searchParams.getAll("sensorDevice").length, edits)) };
      if (hold) await hold;
      return route.fulfill(answer);
    });
    await page.route("**/api/import/run**", async (route) => {
      runUrls.push(route.request().url());
      if (runHold) await runHold;
      if (refuse) return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Choose another provenance, or switch off reusing objects." }) });
      return route.fulfill({ status: 200, contentType: "application/x-ndjson", body: JSON.stringify({ result: { experiment: { id: "e", type: "experiment", label: "Trial" }, created: { germplasm: 0, factors: 0, objects: 0, values: 8 } } }) + "\n" });
    });
    const upload = async () => {
      await page.goto("about:blank");
      await page.goto(base + "/#import");
      await idle(page);
      await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("unit\n") });
      await page.locator('[data-section="choices"]').waitFor({ state: "attached" }); // folded away when nothing is left to ask
      await idle(page);
    };
    const provenance = page.locator("#importProvenance"), name = page.locator("#importNewProvenance"), run = page.locator("#importRunBtn");
    const selected = () => provenance.evaluate((el) => (el as HTMLSelectElement).selectedOptions[0].textContent);

    // One sensor, a matching provenance in PHIS.
    await upload();
    assert.equal(await page.locator('label[for="importProvenance"]').innerText(), "Provenance");
    assert.equal(await provenance.inputValue(), "prov:pe", "the matched one is preselected");
    assert.equal(await page.locator("select[data-sensor]").count(), 0, "one sensor: nothing to ask");
    assert.equal(await name.isVisible(), false);
    await tab(page, "choices");
    const choices = (await page.locator('[data-section="choices"]').innerText()).replace(/\s+/g, " ");
    assert.match(choices, /Record this import as an annotation on the experiment \(files, what was written, what was left out, warnings\) PHIS records your account on it \?/);
    await provenance.selectOption({ label: "New..." });
    assert.equal(await name.isVisible(), true);
    assert.match(await page.locator('[data-section="choices"]').innerText(), /A new provenance is for a change in how values are calculated, not for a new date or site\./);
    assert.equal(await run.isDisabled(), true, "no name yet");
    await name.fill("PlantEye v2");
    await run.click();
    await page.locator("#importOpenBtn").waitFor();
    let q = new URL(runUrls.at(-1)!).searchParams;
    assert.equal(q.get("newProvenance"), "PlantEye v2");
    assert.equal(q.has("provenance") || q.has("sensorDevice"), false);

    // No match: the instrument's own name is offered as new, and nothing needs to be sent for it.
    cfg = { count: 12, sensors: ["A"], matched: undefined };
    await upload();
    assert.equal(await selected(), "New: PlantEye_Parameters");
    await run.click();
    await page.locator("#importOpenBtn").waitFor();
    q = new URL(runUrls.at(-1)!).searchParams;
    assert.equal(q.has("provenance") || q.has("newProvenance"), false);

    // Two sensors: a device for each, before the run; the plan is asked again with them, and what was chosen stays.
    cfg = { count: 12, sensors: ["A", "B"], matched: "prov:pe" };
    await upload();
    assert.deepEqual(await page.locator("select[data-sensor]").evaluateAll((els) => els.map((e) => (e as HTMLSelectElement).labels![0].textContent)), ["Sensor A", "Sensor B"]);
    assert.equal(await run.isDisabled(), true, "no devices yet");
    await provenance.selectOption("prov:other");
    const a = page.locator('select[data-sensor="A"]'), b = page.locator('select[data-sensor="B"]');
    await a.selectOption("d1");
    await idle(page);
    assert.equal(await run.isDisabled(), true, "sensor B has none");
    assert.deepEqual(new URL(planUrls.at(-1)!).searchParams.getAll("sensorDevice"), ["A=d1"]);
    await b.selectOption("d1");
    await idle(page);
    assert.equal(await run.isDisabled(), true, "each sensor needs its own device");
    let release = () => {};
    hold = new Promise<void>((r) => { release = r; });
    await b.selectOption("d2");
    await provenance.selectOption("prov:other"); // another choice while the new count is on its way must not enable the button
    assert.equal(await run.isDisabled(), true, "the count is not in yet");
    hold = null; release();
    await idle(page);
    assert.deepEqual(new URL(planUrls.at(-1)!).searchParams.getAll("sensorDevice"), ["A=d1", "B=d2"]);
    assert.match(await run.innerText(), /8 measured values/);
    assert.deepEqual([await provenance.inputValue(), await a.inputValue(), await b.inputValue()], ["prov:other", "d1", "d2"]);
    await provenance.selectOption({ label: "New..." });
    await name.fill("PlantEye v3");
    await page.locator("#importNote").uncheck();
    await a.selectOption("d2");
    await idle(page);
    await a.selectOption("d1");
    await idle(page);
    assert.deepEqual([await provenance.inputValue(), await name.inputValue(), await name.isVisible()], ["__new__", "PlantEye v3", true], "a typed name survives a re-plan");
    await provenance.selectOption("prov:other");
    await run.click();
    await page.locator("#importOpenBtn").waitFor();
    assert.match(runUrls.at(-1)!, /provenance=prov%3Aother/);
    assert.match(runUrls.at(-1)!, /sensorDevice=A%3Dd1&sensorDevice=B%3Dd2/);

    // Why Run is off is said in words, and so is the way out when the scanner isn't listed.
    await upload();
    const why = page.locator("#importWhy"), problem = page.locator(".import-problem");
    assert.equal(await why.innerText(), "Choose the device of each sensor first");
    assert.match(await page.locator('[data-section="choices"]').innerText(), /Device not listed\? Add it under Browse > Devices, then choose the file again\./);
    await a.selectOption("d1");
    await idle(page);

    // A re-plan that fails says so, offers another try, and keeps Run off: the shown count is not the run's.
    for (const [answer, said] of [[{ status: 500, contentType: "application/json", body: JSON.stringify({ error: "PHIS is down" }) }, /PHIS is down/], [{ status: 200, contentType: "application/json", body: "not json" }, /Couldn't update the counts/]] as const) {
      fail = answer;
      await b.selectOption("");
      await b.selectOption("d2");
      await idle(page);
      assert.match(await problem.innerText(), said);
      assert.equal(await run.isDisabled(), true);
      assert.equal(await why.innerText(), "The counts weren't updated: use Try again.");
      await provenance.selectOption("prov:other");
      assert.equal(await run.isDisabled(), true, "another choice doesn't release it");
      fail = null;
      await problem.getByRole("button", { name: "Try again" }).click();
      await idle(page);
      assert.equal(await problem.count(), 0);
      assert.equal(await run.isDisabled(), false);
      assert.match(await run.innerText(), /8 measured values/);
    }
    assert.equal(await why.isVisible(), false);

    // A pencil Save while a re-plan is pending: it carries the chosen sensors, and the older answer doesn't replace it.
    let letGo = () => {};
    hold = new Promise<void>((r) => { letGo = r; });
    await a.selectOption("");
    assert.equal(await why.innerText(), "Updating the counts…");
    hold = null;
    await tab(page, "experiment");
    await page.locator('.import-edit[data-edit="experiment"]').click();
    await page.locator('input[data-k="name"]').fill("Renamed");
    await page.locator('.import-editor [data-act="save"]').click();
    await page.locator(".import-edited").waitFor();
    assert.deepEqual(new URL(planUrls.at(-1)!).searchParams.getAll("sensorDevice"), ["B=d2"]);
    letGo();
    await idle(page);
    assert.equal(await page.locator(".import-edited").count(), 1, "the older answer is not shown");
    await tab(page, "choices");
    await a.selectOption("d1");
    await idle(page);
    assert.deepEqual(planEdits.at(-1), { experiment: { name: "Renamed" } });

    // A refusal at Run wrote nothing: the review is back, usable, with what was chosen and the reason.
    refuse = true;
    const asked = planUrls.length;
    await run.click();
    await problem.waitFor();
    await idle(page);
    assert.equal(planUrls.length, asked + 1, "the plan is read again, so counts and the provenance list are current");
    assert.equal(await problem.count(), 1);
    assert.match(await problem.innerText(), /Choose another provenance, or switch off reusing objects\./);
    assert.deepEqual([await provenance.inputValue(), await a.inputValue(), await b.inputValue()], ["prov:other", "d1", "d2"]);
    assert.deepEqual([await provenance.isEnabled(), await a.isEnabled(), await run.isEnabled()], [true, true, true]);
    refuse = false;
    let finish = () => {};
    runHold = new Promise<void>((r) => { finish = r; });
    await run.click();
    await page.locator("#importStep").waitFor();
    assert.equal(await problem.count(), 0, "the refusal is gone once the run starts again");
    runHold = null; finish();
    await page.locator("#importOpenBtn").waitFor();
    assert.equal(await problem.count(), 0);

    // With one sensor Run stays usable after a failed re-plan; once clicked nothing offers or draws a second run.
    cfg = { count: 12, sensors: ["A"], matched: "prov:pe", reuse: true };
    await upload();
    fail = { status: 500, contentType: "application/json", body: JSON.stringify({ error: "PHIS is down" }) };
    await tab(page, "objects");
    await page.locator("#importReuse").uncheck();
    await problem.waitFor();
    await idle(page);
    assert.equal(await run.isEnabled(), true);
    // While a pencil Save is on its way Run is held (names become permanent URIs): refused or accepted, it is released after.
    await tab(page, "experiment");
    await page.locator('.import-edit[data-edit="experiment"]').click();
    await page.locator('input[data-k="name"]').fill("Late");
    for (const refusing of [true, false]) {
      if (!refusing) fail = null;
      let answer = () => {};
      hold = new Promise<void>((r) => { answer = r; });
      await page.locator('.import-editor [data-act="save"]').click();
      assert.equal(await run.isDisabled(), true, "held while the Save is on its way");
      assert.equal(await why.innerText(), "Updating the counts…");
      hold = null; answer();
      await idle(page);
      assert.equal(await run.isEnabled(), true, "released");
      assert.equal(await why.isVisible(), false);
      assert.equal(await page.locator(".import-editor").count(), refusing ? 1 : 0);
    }
    // A run with an editor open and a failed re-plan beside it: both go, and the section shows its text again.
    fail = { status: 500, contentType: "application/json", body: JSON.stringify({ error: "PHIS is down" }) };
    await tab(page, "objects");
    await page.locator("#importReuse").click();
    await problem.waitFor();
    await idle(page);
    fail = null;
    await tab(page, "experiment");
    await page.locator('.import-edit[data-edit="experiment"]').click();
    runHold = new Promise<void>((r) => { finish = r; });
    await run.click();
    await page.locator("#importStep").waitFor();
    assert.equal(await problem.count(), 0, "no Try again during a run");
    assert.deepEqual([await page.locator("#importReuse").isDisabled(), await page.locator('.import-edit[data-edit="experiment"]').isDisabled(), await page.locator(".import-editor").count()], [true, true, 0]);
    assert.equal(await page.locator(".import-section.editing").count(), 0);
    assert.equal(await page.locator('[data-section="experiment"] > p').first().isVisible(), true);
    runHold = null; finish();
    await page.locator("#importOpenBtn").waitFor();
    assert.equal(await problem.count(), 0);

    // No values: no provenance to choose.
    cfg = { count: 0, sensors: [], matched: "prov:pe" };
    await upload();
    assert.equal(await provenance.count(), 0);
    assert.deepEqual(scriptErrors, []);
  });
});

// ---------- search ----------
async function stubSearch(page: import("playwright").Page, answer: (u: URL) => unknown, delayMs: (u: URL) => number = () => 0) {
  await page.route("**/api/search*", async (r) => {
    const u = new URL(r.request().url());
    const wait = delayMs(u);
    if (wait) await new Promise((res) => setTimeout(res, wait));
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answer(u)) });
  });
}
async function typeSearch(page: import("playwright").Page, q: string) {
  await page.locator("#searchInput").fill(q);
  await idle(page); // 250 ms debounce + the stubbed answer
}
const ANN = [
  { type: "experiment", total: 1, items: [{ id: "e1", type: "experiment", label: "Annika trial" }] },
  { type: "germplasm", total: 182, items: [{ id: "g1", type: "germplasm", label: "Annika" }, { id: "g2", type: "germplasm", label: "Annikki" }] },
];

test("e2e: search shows matches per type with honest counts; click selects, ctrl adds, Select all takes what is shown; Esc goes back", async () => {
  await withServerAndBrowser(async (base, page) => {
    await stubSearch(page, () => ANN);
    await page.goto(base + "/#browse");
    await idle(page);
    await typeSearch(page, "ann");
    assert.equal(await page.locator("#paneTitle").textContent(), "Search: “ann”");
    const heads = await page.locator("#rowlist .search-group").allInnerTexts();
    assert.equal(heads.length, 2);
    assert.match(heads[1], /2 of 182/i);

    await page.locator("#rowlist .row", { hasText: "Annika trial" }).click();
    await idle(page);
    assert.equal(await page.locator("#selList .sel-item").count(), 1);
    await page.locator("#rowlist .row[data-id='g1']").click({ modifiers: ["Control"] }); // by id: "Annika" is also in "Annika trial"
    await idle(page);
    assert.equal(await page.locator("#selList .sel-item").count(), 2);

    assert.match(await page.locator("#searchSelectAll").innerText(), /Select all 3 shown/);
    assert.match(await page.locator("#paneCount").innerText(), /183 match/);
    await page.locator("#searchSelectAll").click();
    await idle(page);
    assert.equal(await page.locator("#selList .sel-item").count(), 3);

    await page.locator("#searchInput").press("Escape");
    await idle(page);
    assert.equal(await page.locator("#paneTitle").textContent(), "Graph");
    assert.equal(await page.locator("#searchInput").inputValue(), "");
    assert.equal(await page.locator("#selList .sel-item").count(), 3, "leaving the search keeps the selection");
    assert.equal(await page.locator("#addToSelectionBtn").count(), 0, "\"Add to selection…\" is retired — the search bar does its job");
  });
});

test("e2e: Show more asks for the next page of that one type and appends it", async () => {
  await withServerAndBrowser(async (base, page) => {
    const urls: string[] = [];
    await stubSearch(page, (u) => {
      urls.push(u.search);
      return u.searchParams.get("type") === "germplasm"
        ? [{ type: "germplasm", total: 182, items: [{ id: "g21", type: "germplasm", label: "Annette" }] }]
        : ANN;
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await typeSearch(page, "ann");
    await page.locator("#rowlist .search-more").click();
    await idle(page);
    assert.ok(urls.some((s) => s.includes("type=germplasm") && s.includes("page=1")));
    assert.equal(await page.locator("#rowlist .row", { hasText: "Annette" }).count(), 1);
    assert.match((await page.locator("#rowlist .search-group").allInnerTexts())[1], /3 of 182/i);
  });
});

test("e2e: a late answer to an older query is dropped", async () => {
  await withServerAndBrowser(async (base, page) => {
    await stubSearch(
      page,
      (u) => (u.searchParams.get("q") === "a" ? [{ type: "germplasm", total: 1, items: [{ id: "gs", type: "germplasm", label: "Stale" }] }] : ANN),
      (u) => (u.searchParams.get("q") === "a" ? 800 : 0)
    );
    await page.goto(base + "/#browse");
    await idle(page);
    await page.locator("#searchInput").fill("a");
    await idle(page); // the "a" request is now in flight (800 ms)
    await page.locator("#searchInput").fill("ann");
    await idle(page);
    assert.equal(await page.locator("#rowlist .row", { hasText: "Stale" }).count(), 0);
    assert.equal(await page.locator("#paneTitle").textContent(), "Search: “ann”");
  });
});

test("e2e: search states — nothing found, a type that couldn't be searched, HTML in a name shown as text", async () => {
  await withServerAndBrowser(async (base, page) => {
    const evil = `<img src=x onerror="window.__pwned=1">Evil`;
    await stubSearch(page, (u) => u.searchParams.get("q") === "zzz" ? [] : [
      { type: "germplasm", total: 0, items: [], error: "boom" },
      { type: "experiment", total: 1, items: [{ id: "e-evil", type: "experiment", label: evil }] },
    ]);
    await page.goto(base + "/#browse");
    await idle(page);
    await typeSearch(page, "zzz");
    assert.match(await page.locator("#rowlist").innerText(), /No matches for “zzz”\./);
    await typeSearch(page, "ev");
    assert.match(await page.locator("#rowlist").innerText(), /couldn't be searched/i);
    assert.match(await page.locator("#rowlist").innerText(), /<img src=x/);
    assert.equal(await page.locator("#rowlist img").count(), 0);
    assert.equal(await page.evaluate(() => (window as any).__pwned), undefined);
  });
});

test("e2e: `›` on a result opens it at its real place and ends the search; a crumb also ends it", async () => {
  await withServerAndBrowser(async (base, page) => {
    await stubSearch(page, () => ANN);
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: "x", relations: [] }) }));
    await page.goto(base + "/#browse");
    await idle(page);
    await typeSearch(page, "ann");
    await page.locator("#rowlist .row", { hasText: "Annika trial" }).locator(".row-nav").click();
    await idle(page);
    assert.match((await page.locator(".crumb").allInnerTexts()).join(" "), /Experiments.*Annika trial/);
    assert.equal(await page.locator("#searchInput").inputValue(), "");
    assert.doesNotMatch(await page.locator("#paneTitle").textContent(), /^Search/);

    await typeSearch(page, "ann");
    await page.locator(".crumb").first().click();
    await idle(page);
    assert.equal(await page.locator("#searchInput").inputValue(), "");
    assert.equal(await page.locator("#paneTitle").textContent(), "Graph");
  });
});

test("e2e: tree rows stay clickable while search answers arrive (searching again keeps the gathered selection editable)", async () => {
  await withServerAndBrowser(async (base, page) => {
    await stubSearch(page, (u) => (u.searchParams.get("q") === "ann" ? ANN : []));
    await page.goto(base + "/#browse");
    await idle(page);
    await typeSearch(page, "ann");
    await page.locator("#rowlist .row", { hasText: "Annika trial" }).click();
    await typeSearch(page, "zzz"); // a new answer (without e1) re-renders the list pane on its own
    await page.locator("#treeArea .row[data-id='e1']").click({ modifiers: ["Control"] });
    await idle(page);
    assert.equal(await page.locator("#selList .sel-item").count(), 0, "ctrl-click on the tree row toggled it out");
  });
});

test("e2e: Select all adds the shown results to what is already selected", async () => {
  await withServerAndBrowser(async (base, page) => {
    await stubSearch(page, (u) => (u.searchParams.get("q") === "plot"
      ? [{ type: "scientific_object", total: 1, items: [{ id: "so-1", type: "scientific_object", label: "Plot 1" }] }]
      : ANN));
    await page.goto(base + "/#browse");
    await idle(page);
    await typeSearch(page, "plot");
    await page.locator("#rowlist .row", { hasText: "Plot 1" }).click();
    await typeSearch(page, "ann");
    await page.locator("#searchSelectAll").click();
    await idle(page);
    assert.equal(await page.locator("#selList .sel-item").count(), 4, "Plot 1 stays, the 3 shown join it");
  });
});

test("e2e: clicking a search result never reorders the groups under the cursor", async () => {
  await withServerAndBrowser(async (base, page) => {
    await stubSearch(page, () => [
      { type: "person", total: 1, items: [{ id: "p1", type: "person", label: "Ann Smith" }] },
      { type: "scientific_object", total: 1, items: [{ id: "so-a", type: "scientific_object", label: "Ann plot" }] },
      { type: "germplasm", total: 1, items: [{ id: "g1", type: "germplasm", label: "Annika" }] },
    ]);
    await page.goto(base + "/#browse");
    await idle(page);
    await typeSearch(page, "ann");
    const before = await page.locator("#rowlist .search-group").allTextContents();
    await page.locator("#rowlist .row[data-id='g1']").click();
    await idle(page);
    assert.deepEqual(await page.locator("#rowlist .search-group").allTextContents(), before);
  });
});

test("e2e: with something selected, search says what each result is to it — can link first, already linked when known, can't link last", async () => {
  await withServerAndBrowser(async (base, page) => {
    await stubSearch(page, (u) => u.searchParams.get("q") === "plot"
      ? [{ type: "scientific_object", total: 1, items: [{ id: "so-1", type: "scientific_object", label: "Plot 1" }] }]
      : [
          { type: "person", total: 1, items: [{ id: "p1", type: "person", label: "Ann Smith" }] },
          { type: "germplasm", total: 2, items: [{ id: "g1", type: "germplasm", label: "Annika" }, { id: "g2", type: "germplasm", label: "Annikki" }] },
        ]);
    await page.goto(base + "/#browse");
    await idle(page);
    await typeSearch(page, "plot");
    await page.locator("#rowlist .row", { hasText: "Plot 1" }).click();
    await page.evaluate(() => { NODE_DETAIL["so-1"] = { relations: [{ label: "Germplasm", items: [{ id: "g2", type: "germplasm", label: "Annikki" }] }] }; });
    await typeSearch(page, "ann");

    const heads = await page.locator("#rowlist .search-group").allInnerTexts();
    assert.match(heads[0], /germplasm/i, "the type that can link comes first");
    const typeLine = (label: string) => page.locator("#rowlist .row", { hasText: label }).first().locator(".row-type").innerText();
    assert.match(await typeLine("Annika"), /can link/);
    assert.match(await typeLine("Annikki"), /already linked/);
    assert.match(await typeLine("Ann Smith"), /can't link/);

    // Nothing selected: no notes.
    await page.evaluate(() => { selection = new Map(); refreshLeftPane(); });
    assert.doesNotMatch(await typeLine("Annika"), /link/);
  });
});

// ---------- factors ----------
const FL = "https://phis.pheno.no/id/factor/exp.rep";
const levelDetail = (label = "Replicate") => ({
  uri: FL, actions: ["rename", "delete"], deleteRemovesLinks: true, deleteWarning: "It also removes its level from 100 scientific objects in PBar1x4.",
  relations: [
    { label: "Experiment", items: [{ id: "exp-1", type: "experiment", label: "PBar1x4" }] },
    { label: "Levels", items: [1, 2].map((n) => ({ id: `${FL}.${n}`, type: "factor_level", label: `${label}: ${n}`, factor: FL })) },
  ],
});

test("e2e: level chips select with ctrl; plant + level reads 'Set Replicate: 2 on PB001…'; two levels of one factor still give the button; HTML names stay text", async () => {
  await withServerAndBrowser(async (base, page) => {
    const evil = `<img src=x onerror="window.__pwned=1">Rep`;
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(levelDetail(evil)) }));
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => { selection = new Map([["so-1", { id: "so-1", type: "scientific_object", label: "PB001" }]]); });
    await page.evaluate(() => openNode({ id: "https://phis.pheno.no/id/factor/exp.rep", type: "factor", label: "Replicate" }));
    await idle(page);
    await page.locator(`.chip[data-openid="${FL}.2"]`).click({ modifiers: ["Control"] });
    await idle(page);
    assert.match(await page.locator("#linkSelectionBtn").innerText(), /^Set .*Rep: 2 on PB001…$/);
    await page.locator(`.chip[data-openid="${FL}.1"]`).click({ modifiers: ["Control"] });
    await idle(page);
    assert.match(await page.locator("#linkSelectionBtn").innerText(), /^Set /, "two levels of one factor are allowed, as PHIS allows them");
    assert.equal(await page.locator("img").count(), 0);
    assert.equal(await page.evaluate(() => (window as any).__pwned), undefined);
  });
});

test("e2e: set a level on a plant not in its experiment — asked to add it there first, then the level is set", async () => {
  await withServerAndBrowser(async (base, page) => {
    const links: any[] = [];
    await page.route("**/api/link", (r) => {
      const b = r.request().postDataJSON();
      links.push(b);
      const asks = links.length === 1;
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(asks
        ? { needsExperiment: { notInAny: [{ id: "so-1", label: "PB001" }], placeOptions: [{ id: "exp-1", type: "experiment", label: "PBar1x4" }] } }
        : { ok: true, linkedPairs: 1, alreadyLinked: 0, written: [{ id: "so-1", values: [`${FL}.2`], experiments: ["PBar1x4"], only: false }] }) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate((fl) => linkItems([{ type: "scientific_object", id: "so-1" }, { type: "factor_level", id: `${fl}.2` }]), FL);
    await idle(page);
    assert.match((await page.locator("#actionbar").innerText()).replace(/\s+/g, " "), /PB001 isn't in PBar1x4, where this factor level belongs\. Add it there first\?/);
    await page.locator("#linkList .newmenu-item", { hasText: "PBar1x4" }).click();
    await page.locator(".linkmenu-confirm").click();
    await idle(page);
    assert.deepEqual(links[1].items, [{ type: "scientific_object", id: "so-1" }, { type: "experiment", id: "exp-1" }], "the plant is added to the experiment");
    assert.deepEqual(links[2].items, [{ type: "scientific_object", id: "so-1" }, { type: "factor_level", id: `${FL}.2` }], "then the level is set");
  });
});

test("e2e: + New factor asks for levels (one per line) and posts them; with two experiments it is offered too (one factor, linked to both)", async () => {
  await withServerAndBrowser(async (base, page) => {
    let posted: any = null;
    await page.route("**/api/create", (r) => { posted = r.request().postDataJSON(); return r.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: FL, type: "factor", label: "Replicate" }) }); });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => { selection = new Map([["exp-1", { id: "exp-1", type: "experiment", label: "PBar1x4" }]]); renderActionbar(); });
    await page.locator("#newBtn").click();
    await page.locator("#newList .newmenu-item", { hasText: "factor" }).click();
    await page.locator("dialog input[name=name]").fill("Replicate");
    await page.locator("dialog textarea[name=levels]").fill("1\n2");
    await page.locator("dialog button[value=ok]").click();
    await idle(page);
    // A form may send a textarea's line breaks as \r\n — the server splits on both.
    assert.deepEqual({ ...posted, fields: { levels: posted.fields.levels.replace(/\r/g, "") } }, { type: "factor", name: "Replicate", links: [{ type: "experiment", id: "exp-1" }], fields: { levels: "1\n2" } });

    await page.evaluate(() => { selection = new Map([["exp-1", { id: "exp-1", type: "experiment", label: "A" }], ["exp-2", { id: "exp-2", type: "experiment", label: "B" }]]); renderActionbar(); });
    await page.locator("#newBtn").click();
    const item = page.locator("#newList .newmenu-item", { hasText: "factor" });
    assert.equal(await item.isDisabled(), false, "PHIS lets experiments share a factor");
    await item.click();
    await page.locator("dialog input[name=name]").fill("Shared");
    await page.locator("dialog textarea[name=levels]").fill("1");
    await page.locator("dialog button[value=ok]").click();
    await idle(page);
    assert.deepEqual(posted.links, [{ type: "experiment", id: "exp-1" }, { type: "experiment", id: "exp-2" }], "both experiments are sent: the server makes it in the first and links the second");
  });
});

test("e2e: the delete confirm counts again at delete time — a level set since the factor was opened is not missed", async () => {
  await withServerAndBrowser(async (base, page) => {
    let loads = 0;
    await page.route("**/api/node-detail*", (r) => {
      loads++;
      const d = levelDetail();
      d.deleteWarning = loads === 1 ? "No scientific object uses it." : "It also removes its level from 20 scientific objects in PBar1x4.";
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(d) });
    });
    let msg = "";
    page.on("dialog", (d) => { msg = d.message(); return d.dismiss(); });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openNode({ id: "https://phis.pheno.no/id/factor/exp.rep", type: "factor", label: "Replicate" }));
    await idle(page);
    await page.evaluate(() => deleteNode({ id: "https://phis.pheno.no/id/factor/exp.rep", type: "factor", label: "Replicate" }));
    await idle(page);
    assert.match(msg, /removes its level from 20 scientific objects/);
  });
});

test("e2e: + New factor from the Factors list with two experiments picked opens the form and sends both", async () => {
  await withServerAndBrowser(async (base, page) => {
    let posted: any = null;
    await page.route("**/api/create", (r) => { posted = r.request().postDataJSON(); return r.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: FL, type: "factor", label: "Shared" }) }); });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Information");
    await openRow(page, "Factors");
    await page.locator("#newStandaloneBtn").click();
    await idle(page);
    assert.match(await page.locator("#linkList .linkmenu-title").textContent() ?? "", /in which experiment\(s\)\?$/); // CSS-uppercased: read the text
    const rows = page.locator("#linkList .linkmenu-items .newmenu-item");
    await rows.nth(0).click();
    await rows.nth(1).click({ modifiers: ["Control"] });
    await page.locator(".linkmenu-confirm").click();
    await idle(page);
    assert.equal(await page.locator("dialog[open]").count(), 1, "the form opens");
    await page.locator("dialog input[name=name]").fill("Shared");
    await page.locator("dialog textarea[name=levels]").fill("1");
    await page.locator("dialog button[value=ok]").click();
    await idle(page);
    assert.equal(posted.links.length, 2, "both experiments are sent");
  });
});

test("e2e: plain click on a level opens the level's own page (Factors › Replicate › Replicate: 2) with its connections", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/node-detail*", (r) => {
      const isLevel = new URL(r.request().url()).searchParams.get("type") === "factor_level";
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(isLevel
        ? { uri: `${FL}.2`, actions: ["link"], relations: [
            { label: "Factor", items: [{ id: FL, type: "factor", label: "Replicate" }] },
            { label: "Experiment", items: [{ id: "exp-1", type: "experiment", label: "PBar1x4" }] },
            { label: "Scientific objects", items: [{ id: "so-1", type: "scientific_object", label: "PB001" }] },
          ] }
        : levelDetail()) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openRelatedNode({ id: "https://phis.pheno.no/id/factor/exp.rep", type: "factor", label: "Replicate" }));
    await idle(page);
    await page.locator(`.chip[data-openid="${FL}.2"]`).click();
    await idle(page);
    const crumbs = (await page.locator(".crumb").allTextContents()).map((c) => c.trim());
    assert.deepEqual(crumbs.slice(-3), ["Factors", "Replicate", "Replicate: 2"]);
    assert.match(await page.locator("#detailBody").innerText(), /PB001/);
    assert.equal(await page.locator("#selList .sel-item").count(), 0, "a plain click opens, it doesn't select");
  });
});

test("e2e: deleting a factor confirms with the counted cascade", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(levelDetail()) }));
    let msg = "";
    page.on("dialog", (d) => { msg = d.message(); return d.dismiss(); });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openNode({ id: "https://phis.pheno.no/id/factor/exp.rep", type: "factor", label: "Replicate" }));
    await idle(page);
    await page.evaluate(() => deleteNode({ id: "https://phis.pheno.no/id/factor/exp.rep", type: "factor", label: "Replicate" }));
    await idle(page);
    assert.equal(msg, "Delete Replicate? It also removes its level from 100 scientific objects in PBar1x4. This cannot be undone.");
  });
});

// ---------- a factor's level list ----------
test("e2e: + New factor level with one factor selected asks its name and posts it under that factor; two factors grey it", async () => {
  await withServerAndBrowser(async (base, page) => {
    let posted: any = null;
    await page.route("**/api/create", (r) => { posted = r.request().postDataJSON(); return r.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: `${FL}.3`, type: "factor_level", label: "Replicate: 3", factor: FL }) }); });
    let asked = "";
    page.on("dialog", (d) => { asked = d.message(); return d.accept("3"); });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate((fl) => { selection = new Map([[fl, { id: fl, type: "factor", label: "Replicate" }]]); renderActionbar(); }, FL);
    await page.locator("#newBtn").click();
    await page.locator("#newList .newmenu-item", { hasText: "factor level" }).click();
    await idle(page);
    assert.equal(asked, "Name for the new factor level?");
    assert.deepEqual(posted, { type: "factor_level", name: "3", links: [{ type: "factor", id: FL }], fields: {} });
    assert.match(await page.locator("#toast").textContent() ?? "", /Created Replicate: 3/);

    await page.evaluate((fl) => { selection = new Map([[fl, { id: fl, type: "factor", label: "A" }], ["f2", { id: "f2", type: "factor", label: "B" }]]); renderActionbar(); }, FL);
    await page.locator("#newBtn").click();
    const item = page.locator("#newList .newmenu-item", { hasText: "factor level" });
    assert.equal(await item.isDisabled(), true);
    assert.match(await item.textContent() ?? "", /one factor only/);
  });
});

test("e2e: a level's page renames it (the factor's list is fetched again) and its delete confirm counts the objects that lose it", async () => {
  await withServerAndBrowser(async (base, page) => {
    let renamedTo: any = null;
    const loads: string[] = [];
    // The factor as the server has it: level 2 is "3" once the rename went through.
    const renamedLevels = () => { const d = levelDetail(); if (renamedTo) d.relations[1].items[1].label = "Replicate: 3"; return d; };
    await page.route("**/api/node-detail*", (r) => {
      const type = new URL(r.request().url()).searchParams.get("type")!;
      loads.push(type);
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(type === "factor_level"
        ? { uri: `${FL}.2`, actions: ["rename", "delete", "link"], deleteRemovesLinks: true, deleteWarning: "It also removes it from 20 scientific objects in PBar1x4.", relations: [
            { label: "Factor", items: [{ id: FL, type: "factor", label: "Replicate" }] },
            { label: "Experiment", items: [{ id: "exp-1", type: "experiment", label: "PBar1x4" }] },
          ] }
        : renamedLevels()) });
    });
    await page.route("**/api/node", (r) => { renamedTo = r.request().postDataJSON(); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: `${FL}.2`, type: "factor_level", label: "Replicate: 3" }) }); });
    const dialogs: string[] = [];
    page.on("dialog", (d) => { dialogs.push(`${d.type()}: ${d.message()} [${d.defaultValue()}]`); return d.type() === "prompt" ? d.accept("Replicate: 3") : d.dismiss(); });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openRelatedNode({ id: "https://phis.pheno.no/id/factor/exp.rep", type: "factor", label: "Replicate" }));
    await idle(page);
    await page.locator(`.chip[data-openid="${FL}.2"]`).click();
    await idle(page);
    await page.locator("#renameNodeBtn").click();
    await idle(page);
    assert.equal(dialogs[0], "prompt: New name for Replicate: 2? [Replicate: 2]");
    assert.deepEqual(renamedTo, { type: "factor_level", id: `${FL}.2`, name: "Replicate: 3" });
    assert.match(await page.locator(".node-title").innerText(), /Replicate: 3/);
    const factorLoads = loads.filter((t) => t === "factor").length;
    await page.locator(".crumb", { hasText: /^Replicate$/ }).click();
    await idle(page);
    assert.equal(loads.filter((t) => t === "factor").length, factorLoads + 1, "the factor's levels are fetched again after the rename");

    await page.locator(`.chip[data-openid="${FL}.2"]`).click();
    await idle(page);
    await page.locator("#deleteNodeBtn").click();
    await idle(page);
    assert.equal(dialogs.at(-1), "confirm: Delete Replicate: 3? It also removes it from 20 scientific objects in PBar1x4. This cannot be undone. []");
  });
});

// ---------- germplasm ----------
test("e2e: + New germplasm from the Germplasm list asks name, type and species (PHIS's species list) and posts them", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/germplasm-species", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: "sp-barley", type: "germplasm", label: "Barley" }]) }));
    let posted: any = null;
    await page.route("**/api/create", (r) => { posted = r.request().postDataJSON(); return r.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "g-new", type: "germplasm", label: "Fager", kind: "variety" }) }); });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Information");
    await openRow(page, "Germplasm");
    await page.locator("#newStandaloneBtn").click();
    await idle(page);
    assert.deepEqual(await page.locator("dialog select[name=rdf_type] option").allTextContents(), ["Choose…", "Species", "Variety", "Accession"]);
    await page.locator("dialog input[name=name]").fill("Fager");
    await page.locator("dialog select[name=rdf_type]").selectOption("vocabulary:Variety");
    await page.locator("dialog select[name=species]").selectOption("sp-barley");
    await page.locator("dialog button[value=ok]").click();
    await idle(page);
    assert.deepEqual(posted, { type: "germplasm", name: "Fager", links: [], fields: { rdf_type: "vocabulary:Variety", species: "sp-barley" } });
  });
});

test("e2e: a species and a variety selected read 'Set Oat as species of Annika…' and link; two species give a why; the germplasm list is reloaded after", async () => {
  await withServerAndBrowser(async (base, page) => {
    let linked: any = null;
    await page.route("**/api/link", (r) => { linked = r.request().postDataJSON(); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, linkedPairs: 1, alreadyLinked: 0 }) }); });
    let germplasmLoads = 0;
    await page.route("**/api/germplasm", (r) => { germplasmLoads++; return r.fulfill({ status: 200, contentType: "application/json", body: "[]" }); });
    await page.goto(base + "/#browse");
    await idle(page);
    const oat = { id: "sp-oat", type: "germplasm", label: "Oat", kind: "species" };
    const annika = { id: "v-annika", type: "germplasm", label: "Annika", kind: "variety" };
    const a1 = { id: "a-1", type: "germplasm", label: "A1", kind: "accession" };
    await page.evaluate((s) => { selection = new Map(s.map((x: any) => [x.id, x])); renderActionbar(); }, [annika, oat]);
    assert.equal(await page.locator("#linkSelectionBtn").innerText(), "Set Oat as species of Annika…");
    assert.equal(await page.locator("#unlinkSelectionBtn").count(), 0, "a species can't be unlinked from a variety");

    await page.evaluate((s) => { selection = new Map(s.map((x: any) => [x.id, x])); renderActionbar(); }, [annika, a1]);
    assert.equal(await page.locator("#linkSelectionBtn").innerText(), "Set Annika as variety of A1…");

    await page.evaluate((s) => { selection = new Map(s.map((x: any) => [x.id, x])); renderActionbar(); }, [oat, { ...oat, id: "sp-2", label: "Rye" }, annika]);
    assert.equal(await page.locator("#linkSelectionBtn").count(), 0);
    assert.match(await page.locator("#actionbar").innerText(), /Select one species or variety, and the germplasm to set it on/);

    await page.evaluate((s) => { selection = new Map(s.map((x: any) => [x.id, x])); renderActionbar(); }, [annika, oat]);
    const before = germplasmLoads;
    await page.locator("#linkSelectionBtn").click();
    await idle(page);
    assert.deepEqual(linked, { items: [{ type: "germplasm", id: "v-annika" }, { type: "germplasm", id: "sp-oat" }] });
    assert.equal(germplasmLoads, before + 1);
  });
});

// ---------- people ----------
test("e2e: People lists Accounts, Groups and Profiles; a supervisor chip opens the person's page with its facts and connections, read-only", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/node-detail*", (r) => {
      const type = new URL(r.request().url()).searchParams.get("type");
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(type === "person"
        ? { uri: "https://orcid.org/1", actions: [], facts: [{ label: "Email", value: "<b>anna</b>@uit.no" }, { label: "Affiliation", value: "UiT" }],
            relations: [{ label: "Account", items: [{ id: "acc-1", type: "account", label: "Anna Berg" }] }, { label: "Scientific supervisor of", items: [{ id: "exp-1", type: "experiment", label: "PBar1x4" }] }] }
        : { uri: "exp-1", actions: ["rename", "delete", "link"], relations: [{ label: "Scientific supervisors", field: "scientific_supervisors", items: [{ id: "https://orcid.org/1", type: "person", label: "Anna Berg" }] }] }) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    const labels = (await page.locator("#rowlist .row .row-label").allTextContents()).map((t) => t.trim());
    for (const l of ["Persons", "Projects", "Organizations"]) assert.ok(labels.includes(l), `${l} in ${labels}`);
    await page.locator(".crumb", { hasText: "Graph" }).click(); await openRow(page, "Administration");
    const admin = (await page.locator("#rowlist .row .row-label").allTextContents()).map((t) => t.trim());
    for (const l of ["Accounts", "Groups", "Profiles"]) assert.ok(admin.includes(l), `${l} in ${admin}`);

    await page.evaluate(() => openRelatedNode({ id: "exp-1", type: "experiment", label: "PBar1x4" }));
    await idle(page);
    await page.locator(`.chip[data-openid="https://orcid.org/1"]`).click();
    await idle(page);
    const body = await page.locator("#detailBody").innerText();
    assert.match(body, /Email\s+<b>anna<\/b>@uit\.no/, "facts shown, as text");
    assert.match(body, /Affiliation\s+UiT/);
    assert.match(body, /Anna Berg/);
    assert.match(body, /PBar1x4/);
    assert.equal(await page.locator("#renameNodeBtn, #deleteNodeBtn").count(), 0, "read-only");
    const crumbs = (await page.locator(".crumb").allTextContents()).map((c) => c.trim());
    assert.deepEqual(crumbs.slice(-2), ["Persons", "Anna Berg"]);
  });
});

// ---------- devices ----------
test("e2e: devices + a facility read 'Move Specim FX10e to HOLT_BR_1…', ask the date (today) and post it; two facilities give a why; no Unlink selection", async () => {
  await withServerAndBrowser(async (base, page) => {
    let linked: any = null;
    await page.route("**/api/link", (r) => { linked = r.request().postDataJSON(); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, linkedPairs: 1, alreadyLinked: 0 }) }); });
    let asked = "", askedWhere = "";
    page.on("dialog", (d) => { if (/^Where in/.test(d.message())) { askedWhere = d.message(); return d.accept("bench 2"); } asked = `${d.message()} [${d.defaultValue()}]`; return d.accept("2026-09-30"); });
    await page.goto(base + "/#browse");
    await idle(page);
    const dev = { id: "dev-1", type: "device", label: "Specim FX10e" };
    const fac = { id: "fac-1", type: "facility", label: "HOLT_BR_1" };
    const set = (s: any[]) => page.evaluate((x) => { selection = new Map(x.map((i: any) => [i.id, i])); renderActionbar(); }, s);
    await set([dev, fac]);
    assert.equal(await page.locator("#linkSelectionBtn").innerText(), "Move Specim FX10e to HOLT_BR_1…");
    assert.equal(await page.locator("#unlinkSelectionBtn").count(), 0);
    await page.locator("#linkSelectionBtn").click();
    await idle(page);
    assert.equal(asked, `Moved to HOLT_BR_1 on which date? (YYYY-MM-DD) [${new Date().toISOString().slice(0, 10)}]`);
    assert.deepEqual(linked, { items: [{ type: "device", id: "dev-1" }, { type: "facility", id: "fac-1" }], date: "2026-09-30", position: "bench 2" });
    assert.equal(askedWhere, "Where in HOLT_BR_1? (optional, e.g. bench 2 — leave empty to skip)");

    await set([dev, fac, { id: "fac-2", type: "facility", label: "HOLT_PT" }]);
    assert.equal(await page.locator("#linkSelectionBtn").count(), 0);
    assert.match(await page.locator("#actionbar").innerText(), /A device is in one facility at a time — select one facility/);
  });
});

test("e2e: + New device from the Devices list asks name, type (OpenSILEX's device classes) and optional brand, model, serial number", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/device-types", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: "vocabulary:RGBCamera", type: "rdf_type", label: "RGB camera" }]) }));
    let posted: any = null;
    await page.route("**/api/create", (r) => { posted = r.request().postDataJSON(); return r.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "dev-new", type: "device", label: "ZZ cam" }) }); });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Devices");
    await page.locator("#newStandaloneBtn").click();
    await idle(page);
    await page.locator("dialog input[name=name]").fill("ZZ cam");
    await page.locator("dialog select[name=rdf_type]").selectOption("vocabulary:RGBCamera");
    await page.locator("dialog input[name=brand]").fill("Nikon");
    await page.locator("dialog button[value=ok]").click();
    await idle(page);
    assert.deepEqual(posted, { type: "device", name: "ZZ cam", links: [], fields: { rdf_type: "vocabulary:RGBCamera", brand: "Nikon" } }); // empty optional fields are left out
  });
});

test("e2e: an experiment + people: one 'Add … as <role> of …' button per role (nothing defaulted), and the pick sends that role; a person with other things says why not", async () => {
  await withServerAndBrowser(async (base, page) => {
    let linked: any = null;
    await page.route("**/api/link", (r) => { linked = r.request().postDataJSON(); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, linkedPairs: 1, alreadyLinked: 0 }) }); });
    await page.goto(base + "/#browse");
    await idle(page);
    const exp = { id: "exp-1", type: "experiment", label: "Trial" };
    const ann = { id: "per-1", type: "person", label: "Ann Lee" };
    const set = (s: any[]) => page.evaluate((x) => { selection = new Map(x.map((i: any) => [i.id, i])); renderActionbar(); }, s);
    await set([exp, ann]);
    const roles = await page.locator("#actionbar button[data-role]").allInnerTexts();
    assert.deepEqual(roles, ["Add Ann Lee as scientific supervisor of Trial", "Add Ann Lee as technical supervisor of Trial"]);
    assert.equal(await page.locator("#linkSelectionBtn").count(), 0, "no generic Link button that would pick a role for you");
    await page.locator('#actionbar button[data-role="technical_supervisors"]').click();
    await idle(page);
    assert.deepEqual(linked, { items: [{ type: "experiment", id: "exp-1" }, { type: "person", id: "per-1" }], role: "technical_supervisors" });

    await set([{ id: "prj-1", type: "project", label: "Proj" }, ann, { id: "per-2", type: "person", label: "Bo Ek" }]);
    assert.deepEqual(await page.locator("#actionbar button[data-role]").allInnerTexts(), ["Add Ann Lee and Bo Ek as coordinators of Proj", "Add Ann Lee and Bo Ek as scientific contacts of Proj", "Add Ann Lee and Bo Ek as administrative contacts of Proj"]);

    await set([exp, ann, { id: "fac-1", type: "facility", label: "HOLT" }]);
    assert.equal(await page.locator("#actionbar button[data-role]").count(), 0);
    assert.match(await page.locator("#actionbar").innerText(), /People are linked on their own/);
  });
});

test("e2e: + New person asks first name, last name, email; from an account it is offered, and person + account reads 'Give … the account …'", async () => {
  await withServerAndBrowser(async (base, page) => {
    let posted: any = null;
    await page.route("**/api/create", (r) => { posted = r.request().postDataJSON(); return r.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "per-new", type: "person", label: "Ann Lee" }) }); });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Persons");
    await page.locator("#newStandaloneBtn").click();
    await idle(page);
    assert.match(await page.locator("dialog").innerText(), /First name[\s\S]*Last name[\s\S]*Email/i);
    await page.locator("dialog input[name=name]").fill("Ann");
    await page.locator("dialog input[name=last_name]").fill("Lee");
    await page.locator("dialog input[name=email]").fill("ann@uit.no");
    await page.locator("dialog button[value=ok]").click();
    await idle(page);
    assert.deepEqual(posted, { type: "person", name: "Ann", links: [], fields: { last_name: "Lee", email: "ann@uit.no" } });

    const set = (s: any[]) => page.evaluate((x) => { selection = new Map(x.map((i: any) => [i.id, i])); renderActionbar(); }, s);
    await set([{ id: "acc-1", type: "account", label: "thomas@nmbu.no" }]);
    await page.locator("#newBtn").click();
    assert.equal(await page.locator("#newList .newmenu-item", { hasText: "person" }).isDisabled(), false, "a person can be made for an account");
    await page.locator("#newBtn").click();
    await set([{ id: "per-1", type: "person", label: "Ann Lee" }, { id: "acc-1", type: "account", label: "thomas@nmbu.no" }]);
    assert.equal(await page.locator("#linkSelectionBtn").innerText(), "Give Ann Lee the account thomas@nmbu.no…");
    assert.equal(await page.locator("#unlinkSelectionBtn").count(), 0, "an account can't be taken away again");
  });
});

test("e2e: an empty category says where its things are instead of 'Nothing here yet' (Tabular Data points to experiments and plants)", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Data");
    await openRow(page, "Tabular Data");
    assert.match(await page.locator("#rowlist .empty-hint").innerText(), /open an experiment .* chart grid .* a plant/);
  });
});

test("e2e: a device + one person reads 'Set … as person in charge of …' and can be unlinked; two people say why not", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    const set = (s: any[]) => page.evaluate((x) => { selection = new Map(x.map((i: any) => [i.id, i])); renderActionbar(); }, s);
    const cam = { id: "dev-1", type: "device", label: "Cam A" }, ann = { id: "per-1", type: "person", label: "Ann Lee" };
    await set([cam, ann]);
    assert.equal(await page.locator("#linkSelectionBtn").innerText(), "Set Ann Lee as person in charge of Cam A…");
    assert.equal(await page.locator("#unlinkSelectionBtn").count(), 1);
    await set([cam, ann, { id: "per-2", type: "person", label: "Bo Ek" }]);
    assert.equal(await page.locator("#linkSelectionBtn").count(), 0);
    assert.match(await page.locator("#actionbar").innerText(), /A device has one person in charge/);
  });
});

test("e2e: + New variable from Data > Variables asks name and the four parts (entity, characteristic, method, unit) from OpenSILEX's lists, plus an optional description", async () => {
  await withServerAndBrowser(async (base, page) => {
    const list = (label: string) => JSON.stringify([{ id: `${label}-1`, type: label, label: `${label} one` }]);
    for (const n of ["entities", "characteristics", "methods", "units"]) {
      await page.route(`**/api/variable-${n}`, (r) => r.fulfill({ status: 200, contentType: "application/json", body: list(n) }));
    }
    let posted: any = null;
    await page.route("**/api/create", (r) => { posted = r.request().postDataJSON(); return r.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "var-new", type: "variable", label: "ZZ var" }) }); });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Information");
    await openRow(page, "Variables");
    await openRow(page, "Variables");
    await page.locator("#newStandaloneBtn").click();
    await idle(page);
    await page.locator("dialog input[name=name]").fill("ZZ var");
    await page.locator("dialog button[value=ok]").click();
    await idle(page);
    assert.equal(posted, null, "the four parts are required: nothing is sent without them");
    for (const [k, n] of [["entity", "entities"], ["characteristic", "characteristics"], ["method", "methods"], ["unit", "units"]]) await page.locator(`dialog select[name=${k}]`).selectOption(`${n}-1`);
    await page.locator("dialog button[value=ok]").click();
    await idle(page);
    assert.deepEqual(posted, { type: "variable", name: "ZZ var", links: [], fields: { entity: "entities-1", characteristic: "characteristics-1", method: "methods-1", unit: "units-1" } });
  });
});

const P = (n: number) => ({ id: `so-p${n}`, label: `PB00${n}` });
const STRUCT = {
  truncated: false,
  variables: [{ id: "var-1", label: "Plant Height", count: 1200 }],
  factors: [
    { id: "fac-g", label: "GroupID", unset: [], levels: [
      { id: "lv-g1", type: "factor_level", label: "GroupID: 1", factor: "fac-g", plants: [P(1), P(2)] },
      { id: "lv-g2", type: "factor_level", label: "GroupID: 2", factor: "fac-g", plants: [P(3)] } ] },
    { id: "fac-r", label: "Replicate", unset: [], levels: [
      { id: "lv-r1", type: "factor_level", label: "Replicate: 1", factor: "fac-r", plants: [P(1), P(2), P(3)] } ] },
  ],
  other: [{ id: "so-t1", label: "Tray 31" }],
};
async function openStructuredExperiment(page: import("playwright").Page, base: string, tab: string | null = "plants", struct: object = STRUCT) {
  await page.route("**/api/node-detail*", (r) => {
    const id = new URL(r.request().url()).searchParams.get("id");
    const body = id === "exp-1"
      ? { uri: "exp-1", actions: ["rename", "delete", "link"], relations: [{ label: "Scientific objects", field: "scientific_object", items: [{ id: "so-p1", type: "scientific_object", label: "PB001" }] }], structure: struct }
      : { uri: String(id), actions: [], relations: [] };
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto(base + "/#browse");
  await idle(page);
  await page.evaluate(() => openNode({ id: "exp-1", type: "experiment", label: "Trial" }));
  await idle(page);
  if (tab) { await page.locator(`button.dtab[data-dtab="${tab}"]`).click(); await idle(page); }
}

test("e2e: Compare in 3D: two to four picked pictures side by side, on one scale, turning together", async () => {
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const view = (n: number) => { const b = Buffer.alloc(n * 16); for (let i = 0; i < n; i++) { b.writeFloatLE(i * 10 - n * 5, i * 16); b.writeFloatLE(i * 10, i * 16 + 8); } return b; };
    await page.route("**/api/datafiles*", (r) => r.fulfill(json(new URL(r.request().url()).searchParams.get("experiment") ? [] : [{ id: "cat-datafiles/exp-1", type: "category", label: "Exp one", hint: "9 files" }])));
    const top = (n: number) => ({ plant: "so-" + n, name: "B1-C" + n, id: "t" + n, view: "v" + n });
    await page.route("**/api/scans/grid*", (r) => r.fulfill(json({ scans: [{ scan: "1_a", scanned: "so-b1", name: "Block 1", date: "2026-01-01T10:00:00Z", tops: [top(1), top(2), top(3), top(4), top(5)] }] })));
    await page.route("**/api/scans/content*", (r) => { const id = new URL(r.request().url()).searchParams.get("id")!; return id.startsWith("v") ? r.fulfill({ status: 200, contentType: "application/octet-stream", body: view(2 + Number(id.slice(1))) }) : r.fulfill({ status: 200, contentType: "image/png", body: png }); });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.click('.row[data-id="cat-data"] .row-open');
    await page.click('.row[data-id="cat-datafiles"] .row-open');
    await page.click('.row[data-id="cat-datafiles/exp-1"] .row-open');
    const grid = page.locator("#detailBody .scan-grid");
    await grid.locator('img[alt="B1-C1"]').click({ modifiers: ["Control"] });
    if (!(await page.locator("#scanZipBtn").isVisible())) await page.click("#selButton");
    assert.equal(await page.locator("#scanCompareBtn").count(), 0, "one picture: nothing to compare");
    await grid.locator('img[alt="B1-C3"]').click({ modifiers: ["Control"] });
    await page.locator("#scanCompareBtn").click();
    const cmp = page.locator(".scan-compare");
    await cmp.locator(".scan-fs-cap", { hasText: "points" }).first().waitFor();
    assert.deepEqual(await cmp.locator(".scan-fs-cap").allInnerTexts().then((t) => t.map((x) => x.replace(/ · \d+ points$/, ""))), ["B1-C1 · 1 Jan 2026", "B1-C3 · 1 Jan 2026"]);
    const cams = () => cmp.locator(".scan-canvas").evaluateAll((els) => els.map((el: any) => el.scanView()));
    const [a0, b0] = await cams();
    assert.equal(a0.radius, b0.radius, "one scale, so their sizes compare");
    const box = (await cmp.locator(".scan-canvas").first().boundingBox())!;
    await page.mouse.move(box.x + box.width / 2 + 40, box.y + 20); // away from the points: a plain turn
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 140, box.y + 20, { steps: 5 });
    await page.mouse.up();
    const [a1, b1] = await cams();
    assert.notEqual(a1.yaw, a0.yaw, "the first turned");
    assert.deepEqual([b1.yaw, b1.pitch, b1.zoom], [a1.yaw, a1.pitch, a1.zoom], "and the second with it");
    await page.keyboard.press("Escape");
    await cmp.waitFor({ state: "detached" });
    for (const n of [2, 4, 5]) await grid.locator(`img[alt="B1-C${n}"]`).click({ modifiers: ["Control"] });
    assert.equal(await page.locator("#scanCompareBtn").isDisabled(), true, "five: too many to compare");
    assert.match(await page.locator("#scanCompareBtn").getAttribute("title") ?? "", /2 to 4/);
  });
});

test("e2e: Remove scans: the strictest confirm lists every scan and plant that goes and asks for the count typed; a whole scan when all its plants are picked, else only the picked plants' pictures", async () => {
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    await page.route("**/api/datafiles*", (r) => r.fulfill(json(new URL(r.request().url()).searchParams.get("experiment") ? [] : [{ id: "cat-datafiles/exp-1", type: "category", label: "Exp one", hint: "9 files" }])));
    const top = (n: number, d: number) => ({ plant: "so-" + n, name: "B1-C" + n, id: `t${n}-${d}`, view: `v${n}-${d}` });
    let gridReads = 0;
    await page.route("**/api/scans/grid*", (r) => { gridReads++; return r.fulfill(json({ scans: [
      { scan: "1_a", scanned: "so-b1", name: "Block 1", date: "2026-01-01T10:00:00Z", tops: [top(1, 1), top(2, 1)] },
      { scan: "2_a", scanned: "so-b1", name: "Block 1", date: "2026-01-02T10:00:00Z", tops: [top(1, 2), top(2, 2)] },
    ] })); });
    await page.route("**/api/scans/content*", (r) => r.fulfill({ status: 200, contentType: "image/png", body: png }));
    const removed: string[] = [];
    await page.route("**/api/scans?*", (r) => { if (r.request().method() !== "DELETE") return r.fallback(); const u = new URL(r.request().url()); removed.push(`${u.searchParams.get("scan")} ${u.searchParams.get("plants") ?? "all"}`); return r.fulfill(json({ deleted: 2 })); });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.click('.row[data-id="cat-data"] .row-open');
    await page.click('.row[data-id="cat-datafiles"] .row-open');
    await page.click('.row[data-id="cat-datafiles/exp-1"] .row-open');
    const grid = page.locator("#detailBody .scan-grid"), rows = grid.locator("tbody tr");
    await rows.first().locator('img[alt="B1-C2"]').click({ modifiers: ["Control"] }); // 2 Jan: one plant
    await rows.nth(1).locator('img[alt="B1-C1"]').click({ modifiers: ["Control"] }); // 1 Jan: both plants, so the whole scan
    await rows.nth(1).locator('img[alt="B1-C2"]').click({ modifiers: ["Control"] });
    if (!(await page.locator("#scanRemoveBtn").isVisible())) await page.click("#selButton");
    assert.equal(await page.locator("#scanRemoveBtn").innerText(), "Remove 2 scans…");
    await page.click("#scanRemoveBtn");
    const dlg = page.locator("dialog.scan-remove");
    assert.deepEqual(await dlg.locator("li").allInnerTexts(), [
      "Block 1 · 1 Jan 2026: the whole scan (the scanner's file and the pictures of B1-C1, B1-C2)",
      "Block 1 · 2 Jan 2026: the pictures of B1-C2 (the scanner's file and the other plants stay)",
    ]);
    const go = dlg.getByRole("button", { name: "Remove" });
    assert.equal(await go.isDisabled(), true, "not until the count is typed");
    await dlg.locator("input").fill("3");
    assert.equal(await go.isDisabled(), true);
    await dlg.locator("input").fill("2");
    const before = gridReads;
    await go.click();
    await page.waitForFunction(() => !document.querySelector("dialog.scan-remove"));
    await idle(page);
    assert.deepEqual(removed.sort(), ["1_a all", "2_a so-2"]);
    assert.ok(gridReads > before, "the grid is read again");
    assert.equal(await page.evaluate(() => selection.size), 0, "and the removed picks let go");
  });
});

test("e2e: a file row Ctrl+clicks into the selection, and Download takes it, with picked scans or alone", async () => {
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    await page.route("**/api/datafiles*", (r) => r.fulfill(json(new URL(r.request().url()).searchParams.get("experiment")
      ? [{ id: "f-1", type: "data_file", label: "notes.xlsx · Block 1" }] : [{ id: "cat-datafiles/exp-1", type: "category", label: "Exp one", hint: "3 files" }])));
    await page.route("**/api/scans/grid*", (r) => r.fulfill(json({ scans: [{ scan: "1_a", scanned: "so-b1", name: "Block 1", date: "2026-01-01T10:00:00Z", tops: [{ plant: "so-1", name: "B1-C1", id: "t1", view: "v1" }] }] })));
    await page.route("**/api/scans/content*", (r) => r.fulfill({ status: 200, contentType: "image/png", body: png }));
    const asked: unknown[] = [];
    await page.route("**/api/scans/zip", (r) => { asked.push(r.request().postDataJSON()); return r.fulfill(json({ id: "z1" })); });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.click('.row[data-id="cat-data"] .row-open');
    await page.click('.row[data-id="cat-datafiles"] .row-open');
    await page.click('.row[data-id="cat-datafiles/exp-1"] .row-open');
    await page.locator("#detailBody .scan-grid").waitFor();
    await page.locator('#rowlist .row[data-id="f-1"]').click({ modifiers: ["Control"] });
    if (!(await page.locator("#scanZipBtn").isVisible())) await page.click("#selButton");
    assert.equal(await page.locator("#scanZipBtn").innerText(), "Download 1 file");
    await page.locator('#detailBody img[alt="B1-C1"]').click({ modifiers: ["Control"] });
    assert.equal(await page.locator("#scanZipBtn").innerText(), "Download 1 scan, 1 file");
    await Promise.all([page.waitForEvent("download"), page.click("#scanZipBtn")]);
    assert.deepEqual(asked[0], { experiment: "exp-1", scans: [{ scan: "1_a", scanned: "so-b1", plants: ["so-1"] }], files: ["f-1"] });
  });
});

test("e2e: a plant's 3D view in full screen is a timelapse: a date slider over all its scans, Play runs to the last, all aligned", async () => {
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const view = (n: number) => { const b = Buffer.alloc(n * 16); for (let i = 0; i < n; i++) b.writeFloatLE(i * 10, i * 16 + 8); return b; }; // a stem n points high
    await page.route("**/api/datafiles*", (r) => r.fulfill(json(new URL(r.request().url()).searchParams.get("experiment") ? [] : [{ id: "cat-datafiles/exp-1", type: "category", label: "Exp one", hint: "9 files" }])));
    const scan = (d: number) => ({ scan: d + "_a", scanned: "so-b1", name: "Block 1", date: `2026-01-0${d}T10:00:00Z`, tops: [{ plant: "so-1", name: "B1-C1", id: "t" + d, view: "v" + d }] });
    await page.route("**/api/scans/grid*", (r) => r.fulfill(json({ scans: [scan(1), scan(2), scan(3)] })));
    await page.route("**/api/measurements*", (r) => r.fulfill(json({ columns: [{ key: "2026-01-01" }, { key: "2026-01-02" }, { key: "2026-01-03" }],
      variables: [{ id: "var-h", name: "Height", unit: "mm", values: [{ v: 10 }, { v: 20 }, null] }, { id: "var-l", name: "Leaf area", unit: "cm²", values: [{ v: 1.5 }, { v: 2.25 }, { v: 3 }] }] })));
    const views: string[] = [];
    await page.route("**/api/scans/content*", (r) => { const id = new URL(r.request().url()).searchParams.get("id")!; if (id.startsWith("v")) views.push(id); return id.startsWith("v")
      ? r.fulfill({ status: 200, contentType: "application/octet-stream", body: view(2 * Number(id.slice(1))) }) : r.fulfill({ status: 200, contentType: "image/png", body: png }); });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.click('.row[data-id="cat-data"] .row-open');
    await page.click('.row[data-id="cat-datafiles"] .row-open');
    await page.click('.row[data-id="cat-datafiles/exp-1"] .row-open');
    await page.locator("#detailBody .scan-grid").waitFor();
    // The timelapse belongs to Show growth (a plain click on a grid picture opens just that scan, see the next test).
    await page.evaluate(() => { selection.set("so-1", { id: "so-1", type: "scientific_object", label: "B1-C1" }); renderActionbar(); });
    await page.locator("#showGrowthBtn").click();
    await page.locator("#growthStrip .growth-pic").nth(1).click(); // 2 Jan (the strip runs oldest first)
    const fs = page.locator(".scan-fs"), cap = fs.locator(".scan-fs-cap"), slider = fs.locator(".scan-fs-series input[type=range]");
    await cap.filter({ hasText: "4 points" }).waitFor();
    assert.match(await cap.innerText(), /^B1-C1 · 2 Jan 2026/);
    assert.deepEqual(views.sort(), ["v1", "v2", "v3"], "every date of the plant is loaded, to align them");
    assert.equal(await slider.getAttribute("max"), "2");
    assert.equal(await slider.inputValue(), "1", "opened on the date that was clicked");
    await fs.getByRole("button", { name: "Play" }).click();
    await cap.filter({ hasText: "3 Jan 2026" }).waitFor();
    await fs.getByRole("button", { name: "Play" }).waitFor(); // at the last date it stops
    assert.match(await cap.innerText(), /6 points/);
    await slider.evaluate((el: HTMLInputElement) => { el.value = "0"; el.dispatchEvent(new Event("input", { bubbles: true })); });
    await cap.filter({ hasText: "1 Jan 2026" }).waitFor();
    await page.keyboard.press("ArrowRight");
    await cap.filter({ hasText: "2 Jan 2026" }).waitFor(); // the arrow keys step through the dates too
    assert.equal(await slider.inputValue(), "1");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft"); // no further than the first
    await cap.filter({ hasText: "1 Jan 2026" }).waitFor();
    assert.equal(await slider.inputValue(), "0");
    assert.match(await cap.innerText(), /2 points/);
    // the plant's measured values for the date shown, on screen; Values hides them (remembered)
    const values = fs.locator(".scan-fs-values");
    await values.filter({ hasText: "Height" }).waitFor();
    assert.deepEqual(await values.locator("li").allInnerTexts(), ["Height 10 mm", "Leaf area 1.5 cm²"]);
    await page.keyboard.press("ArrowRight");
    await values.filter({ hasText: "20 mm" }).waitFor();
    await page.keyboard.press("ArrowRight");
    await values.filter({ hasText: "Leaf area 3 cm²" }).waitFor();
    assert.deepEqual(await values.locator("li").allInnerTexts(), ["Height –", "Leaf area 3 cm²"], "a date with no value says so");
    await fs.getByRole("button", { name: "Values" }).click();
    assert.equal(await values.isVisible(), false);
    assert.equal(await page.evaluate(() => localStorage.getItem("ge.tlValues")), "0");
  });
});

test("e2e: the scan grid loads its pictures top down, six at a time, so the first rows are usable first", async () => {
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    await page.route("**/api/datafiles*", (r) => r.fulfill(json(new URL(r.request().url()).searchParams.get("experiment") ? [] : [{ id: "cat-datafiles/exp-1", type: "category", label: "Exp one", hint: "15 files" }])));
    const scan = (d: number) => ({ scan: d + "_a", scanned: "so-b1", name: "Block 1", date: `2026-01-0${d}T10:00:00Z`, tops: [1, 2, 3, 4, 5].map((n) => ({ plant: "so-" + n, name: "B1-C" + n, id: `t${d}-${n}` })) });
    await page.route("**/api/scans/grid*", (r) => r.fulfill(json({ scans: [scan(1), scan(2), scan(3)] })));
    const asked: string[] = [], held: (() => void)[] = [];
    await page.route("**/api/scans/content*", (r) => { asked.push(new URL(r.request().url()).searchParams.get("id")!); held.push(() => r.fulfill({ status: 200, contentType: "image/png", body: png })); });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.click('.row[data-id="cat-data"] .row-open');
    await page.click('.row[data-id="cat-datafiles"] .row-open');
    await page.click('.row[data-id="cat-datafiles/exp-1"] .row-open');
    await page.locator("#detailBody .scan-grid").waitFor();
    await page.waitForTimeout(300); // what is asked for before any answer
    assert.deepEqual(asked, ["t3-1", "t3-2", "t3-3", "t3-4", "t3-5", "t2-1"], "the newest day first, in reading order, six at a time");
    held.splice(0).forEach((go) => go());
    while (asked.length < 15) { held.splice(0).forEach((go) => go()); await page.waitForTimeout(50); }
    held.splice(0).forEach((go) => go());
    assert.deepEqual(asked.slice(6), ["t2-2", "t2-3", "t2-4", "t2-5", "t1-1", "t1-2", "t1-3", "t1-4", "t1-5"]);
  });
});

test("e2e: in the scan grid a block's name and its plants' labels head its column; Ctrl+click picks a picture (that scan), a label (that plant) or the name (the block); a box picks pictures; Show growth shows their plants", async () => {
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    await page.route("**/api/datafiles*", (r) => r.fulfill(json(new URL(r.request().url()).searchParams.get("experiment") ? [] : [{ id: "cat-datafiles/exp-1", type: "category", label: "Exp one", hint: "7 files" }])));
    const top = (n: number, d: number) => ({ plant: "so-" + n, name: "B1-C" + n, id: `t${n}-${d}`, view: `v${n}-${d}` });
    await page.route("**/api/scans/grid*", (r) => r.fulfill(json({ scans: [
      { scan: "1_a", scanned: "so-b1", name: "Block 1", date: "2026-01-01T10:00:00Z", tops: [top(3, 1), top(1, 1)] }, // C2 not scanned that day
      { scan: "2_a", scanned: "so-b1", name: "Block 1", date: "2026-01-02T10:00:00Z", tops: [top(1, 2), top(2, 2), top(3, 2)] },
    ] })));
    await page.route("**/api/scans/content*", (r) => r.fulfill({ status: 200, contentType: "image/png", body: png }));
    await page.goto(base + "/#browse");
    await idle(page);
    await page.click('.row[data-id="cat-data"] .row-open');
    await page.click('.row[data-id="cat-datafiles"] .row-open');
    await page.click('.row[data-id="cat-datafiles/exp-1"] .row-open');
    const grid = page.locator("#detailBody .scan-grid");
    await grid.waitFor();
    assert.equal(await grid.locator("thead .scan-blk").innerText(), "Block 1");
    assert.deepEqual(await grid.locator("thead .scan-plant").allInnerTexts(), ["C1", "C2", "C3"], "the block's plants, in name order");
    const rows = grid.locator("tbody tr");
    assert.deepEqual(await rows.nth(1).locator(".scan-pics > *").evaluateAll((els) => els.map((e) => e.getAttribute("data-name") ?? "gap")), ["B1-C1", "gap", "B1-C3"], "each plant keeps its place; a gap where it wasn't scanned");
    const selected = () => page.evaluate(() => [...selection.values()].map((v: any) => `${v.type} ${v.id} ${v.label}`).sort());
    const on = () => grid.locator(".scan-pic.on").count();
    // a picture: that one scan
    await rows.first().locator('img[alt="B1-C2"]').click({ modifiers: ["Control"] });
    assert.deepEqual(await selected(), ["data_file t2-2 B1-C2 · 2 Jan 2026"], "Ctrl+click picks that picture, and opens nothing");
    assert.equal(await page.locator(".scan-fs").count(), 0);
    assert.equal(await on(), 1, "only that picture is marked");
    assert.deepEqual(await page.locator("#selectionPane .sel-label").evaluateAll((els) => els.map((e) => e.textContent)), ["B1-C2 · 2 Jan 2026"], "and listed in the Selection pane");
    await rows.first().locator('img[alt="B1-C2"]').click({ modifiers: ["Control"] });
    assert.deepEqual(await selected(), [], "a second Ctrl+click drops it");
    // a label: that plant on every date
    await grid.locator("thead .scan-plant", { hasText: "C3" }).click({ modifiers: ["Control"] });
    assert.deepEqual(await selected(), ["scientific_object so-3 B1-C3"]);
    assert.equal(await on(), 2, "the plant is marked on every scan");
    assert.equal(await grid.locator("thead .scan-plant.on").innerText(), "C3");
    await grid.locator("thead .scan-plant", { hasText: "C3" }).click({ modifiers: ["Control"] });
    // the name: the whole block
    await grid.locator("thead .scan-blk").click({ modifiers: ["Control"] });
    assert.deepEqual(await selected(), ["scientific_object so-b1 Block 1"]);
    assert.equal(await on(), 5, "every picture of the block is marked");
    await grid.locator("img").first().evaluate((el) => { (el as any).kept = true; }); // picking and clearing mark the pictures in place: none is read again
    await grid.locator("tbody th").first().click(); // a plain click on something that can't be picked empties the selection
    assert.deepEqual(await selected(), []);
    assert.equal(await on(), 0);
    assert.equal(await page.locator("#selectionPane .sel-label").count(), 0);
    // a plain click on a label or the name opens it
    await page.evaluate(() => { (window as any).opened = []; (window as any).openFromPhis = async (type: string, id: string) => { (window as any).opened.push(`${type} ${id}`); }; });
    await grid.locator("thead .scan-plant", { hasText: "C1" }).click();
    await grid.locator("thead .scan-blk").click();
    assert.deepEqual(await page.evaluate(() => (window as any).opened), ["scientific_object so-1", "scientific_object so-b1"]);
    assert.deepEqual(await selected(), [], "and picks nothing");
    // a box from outside the pictures over the first row's B1-C1 and B1-C2: those two pictures
    const a = (await rows.first().locator('img[alt="B1-C1"]').boundingBox())!, b = (await rows.first().locator('img[alt="B1-C2"]').boundingBox())!;
    await page.mouse.move(a.x + 4, a.y - 6);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width - 4, b.y + b.height - 4, { steps: 5 });
    await page.mouse.up();
    assert.deepEqual(await selected(), ["data_file t1-2 B1-C1 · 2 Jan 2026", "data_file t2-2 B1-C2 · 2 Jan 2026"]);
    assert.equal(await grid.locator("img").first().evaluate((el) => (el as any).kept), true, "the grid was not drawn again");
    // Download: the scans the picks stand for, as one zip the portal streams
    const asked: unknown[] = [];
    await page.route("**/api/scans/zip", (r) => { asked.push(r.request().postDataJSON()); return r.fulfill(json({ id: "z" + asked.length })); });
    if (!(await page.locator("#scanZipBtn").isVisible())) await page.click("#selButton");
    assert.equal(await page.locator("#scanZipBtn").innerText(), "Download 1 scan", "two pictures of one scan");
    const [download] = await Promise.all([page.waitForEvent("download"), page.click("#scanZipBtn")]);
    assert.match(download.url(), /\/api\/scans\/zip\/z1$/, "the browser saves the portal's stream (a download skips page routes; the zip itself is the backend test's)");
    assert.deepEqual(asked[0], { experiment: "exp-1", scans: [{ scan: "2_a", scanned: "so-b1", plants: ["so-1", "so-2"] }], files: [] }, "its original and those two plants' pictures");
    const centre = await grid.locator("thead th").nth(1).evaluate((th) => { const a = th.getBoundingClientRect(), b = th.querySelector(".scan-blk")!.getBoundingClientRect(); return Math.abs((a.left + a.right) / 2 - (b.left + b.right) / 2); });
    assert.ok(centre < 3, `the block's name is centred over its column (off by ${centre})`);
    if (!(await page.locator("#showGrowthBtn").isVisible())) await page.click("#selButton");
    await page.locator("#showGrowthBtn").click();
    const strip = page.locator("#growthStrip");
    await strip.locator(".growth-row").first().waitFor();
    assert.deepEqual(await strip.locator(".growth-row .growth-name").allInnerTexts(), ["B1-C1", "B1-C2"], "the pictures' plants");
    assert.deepEqual(await strip.locator(".growth-row").first().locator(".growth-date").allInnerTexts(), ["2 Jan"], "only the scans picked");
    const big = await strip.locator(".growth-pic").first().evaluate((el) => el.getBoundingClientRect().width);
    assert.ok(big > 200, `two pictures fill the window (${big} px wide)`);
    await page.keyboard.press("Escape");
    await strip.waitFor({ state: "hidden" });
    await grid.locator("thead .scan-blk").click({ modifiers: ["Control"] });
    await page.locator("#showGrowthBtn").click();
    await strip.locator(".growth-row").first().waitFor();
    assert.deepEqual(await strip.locator(".growth-row .growth-name").allInnerTexts(), ["B1-C1", "B1-C2", "B1-C3"], "a block: its plants");
    assert.deepEqual(await strip.locator(".growth-row").first().locator(".growth-date").allInnerTexts(), ["1 Jan", "2 Jan"], "on every date");
  });
});

test("e2e: Show growth of one plant on many dates wraps them onto lines so the pictures fill the window", async () => {
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    await page.route("**/api/datafiles*", (r) => r.fulfill(json(new URL(r.request().url()).searchParams.get("experiment") ? [] : [{ id: "cat-datafiles/exp-1", type: "category", label: "Exp one", hint: "12 files" }])));
    await page.route("**/api/scans/grid*", (r) => r.fulfill(json({ scans: Array.from({ length: 12 }, (_, d) => ({ scan: `${d}_a`, scanned: "so-b1", name: "Block 1", date: `2026-01-${String(d + 1).padStart(2, "0")}T10:00:00Z`, tops: [{ plant: "so-1", name: "B1-C1", id: "t" + d, view: "v" + d }] })) })));
    await page.route("**/api/scans/content*", (r) => r.fulfill({ status: 200, contentType: "image/png", body: png }));
    await page.route("**/api/scans/extent*", (r) => r.fulfill(json({ extent: 10 * (Number(new URL(r.request().url()).searchParams.get("id")!.slice(1)) + 1) }))); // grows 10 to 120
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.click('.row[data-id="cat-data"] .row-open');
    await page.click('.row[data-id="cat-datafiles"] .row-open');
    await page.click('.row[data-id="cat-datafiles/exp-1"] .row-open');
    await page.locator("#detailBody thead .scan-plant").click({ modifiers: ["Control"] });
    if (!(await page.locator("#showGrowthBtn").isVisible())) await page.click("#selButton");
    await page.locator("#showGrowthBtn").click();
    const pics = page.locator("#growthStrip .growth-pic");
    await pics.first().waitFor();
    const boxes = await pics.evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map((r) => ({ top: Math.round(r.top), w: Math.round(r.width) })));
    assert.equal(boxes.length, 12);
    assert.ok(new Set(boxes.map((b) => b.top)).size > 1, "the dates wrap onto more than one line");
    assert.ok(boxes[0].w > 180, `and the pictures are big (${boxes[0].w} px; 12 across would be about 115)`);
    assert.deepEqual(await page.locator("#growthStrip .growth-date").first().innerText(), "1 Jan", "each picture names its date");
    const img = (i: number) => pics.nth(i).locator("img").evaluate((el) => el.getBoundingClientRect().width);
    await page.waitForFunction(() => { const imgs = document.querySelectorAll("#growthStrip .growth-pic img"); return imgs[0].getBoundingClientRect().width < imgs[11].getBoundingClientRect().width / 5; });
    const [first, last] = [await img(0), await img(11)];
    assert.ok(Math.abs(first / last - 1 / 12) < 0.02, `on one scale: the first is a twelfth of the last (${first} vs ${last})`);
    await page.locator("#growthStrip .growth-scale input").uncheck();
    assert.equal(Math.round(await img(0)), Math.round(await img(11)), "Same scale off: each fills its box");
  });
});

test("e2e: Show growth: picked plants, levels or a factor show one row per plant with its pictures from oldest to newest scan, in the charts' groups; a picture opens that scan in 3D", async () => {
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const top = (n: number, d: number) => ({ plant: "so-p" + n, name: "PB00" + n, id: `t${n}-${d}`, view: `v${n}-${d}` });
    const asked: string[] = [];
    await page.route("**/api/scans/grid*", (r) => { asked.push(new URL(r.request().url()).searchParams.get("experiment")!); return r.fulfill(json({ scans: [
      { scan: "2_a", scanned: "so-b", name: "Block 1", date: "2026-01-02T10:00:00Z", tops: [top(1, 2), top(3, 2)] },
      { scan: "1_a", scanned: "so-b", name: "Block 1", date: "2026-01-01T10:00:00Z", tops: [top(1, 1), top(2, 1), top(3, 1)] },
    ] })); });
    await page.route("**/api/scans/content*", (r) => new URL(r.request().url()).searchParams.get("id")!.startsWith("v")
      ? r.fulfill({ status: 200, contentType: "application/octet-stream", body: Buffer.alloc(32) }) : r.fulfill({ status: 200, contentType: "image/png", body: png }));
    await openStructuredExperiment(page, base, "plants");
    assert.equal(await page.locator("#showGrowthBtn").count(), 0, "nothing picked yet");
    await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
    await page.locator("#showGrowthBtn").click(); // no variable needed: the pictures are the point
    const strip = page.locator("#growthStrip");
    await strip.locator(".growth-row").first().waitFor();
    assert.deepEqual(asked, ["exp-1", "exp-1", "exp-1"], "read once by the Overview (the scans fact), once to offer the button (only for plants that have scans), once by the strip itself");
    assert.deepEqual(await strip.locator(".growth-group-title").allInnerTexts(), ["GroupID: 1", "GroupID: 2"], "the charts' groups");
    assert.deepEqual(await strip.locator(".growth-row .growth-name").allInnerTexts(), ["PB001", "PB002", "PB003"]);
    assert.deepEqual(await strip.locator(".growth-row").first().locator(".growth-date").allInnerTexts(), ["1 Jan", "2 Jan"], "oldest first: growth reads left to right");
    assert.equal(await strip.locator(".growth-row").nth(1).locator(".growth-miss").count(), 1, "PB002 was not scanned on 2 Jan");
    await strip.locator(".growth-row").first().locator("img").nth(1).click();
    const fs = page.locator(".scan-fs");
    await fs.locator(".scan-fs-cap", { hasText: "2 points" }).waitFor();
    assert.match(await fs.locator(".scan-fs-cap").innerText(), /^PB001 · 2 Jan 2026/);
    await fs.getByRole("button", { name: "Close" }).click();
    assert.equal(await page.locator(".scan-fs").count(), 0);
    assert.ok(await strip.isVisible(), "closing the 3D view goes back to the strip");
  });
});

test("e2e: an experiment's page has tabs with counts; the Overview holds the factors, variables and a folded About, not the long lists", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openStructuredExperiment(page, base, null);
    const tabs = (await page.locator("button.dtab").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
    assert.deepEqual(tabs, ["Overview", "Variables 1", "Plants 4", "Factors 2", "Species 0", "Data files"], "counts in the labels (4 = 3 plants + 1 tray)");
    assert.equal((await page.locator("button.dtab.on").innerText()).trim(), "Overview", "the Overview opens first");
    const ov = (await page.locator("#detailBody").innerText()).replace(/\s+/g, " ");
    assert.equal(await page.locator("#detailBody .ov-card").count(), 0, "the tabs already count");
    assert.equal(await page.locator("#detailBody details.about").getAttribute("open"), null);
    assert.equal(await page.locator("#detailBody .hx-plant").count(), 0, "no plant list on the Overview");
    assert.equal(await page.locator("#detailBody .hx-fac").count(), 0);
  });
});

test("e2e: the Variables tab lists variables with counts; Plants has a box per factor and level, trays under 'Not in a factor'; tabs keep the selection", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openStructuredExperiment(page, base, "variables");
    const body = page.locator("#detailBody");
    assert.match(await body.locator(".rel-group", { hasText: "Variables measured" }).innerText(), /Plant Height\s*·\s*1,200/);
    await page.locator('button.dtab[data-dtab="plants"]').click();
    assert.equal(await body.locator(".hx-fac").count(), 2, "the first factor and 'Not in a factor'");
    assert.equal(await body.locator('.hx-fac[data-fac="fac-g"] .hx-level').count(), 2);
    assert.equal(await body.locator('.hx-plant[data-id="so-p1"]').count(), 1);
    await body.locator('button.pill[data-by="fac-r"]').click();
    assert.equal(await body.locator('.hx-fac[data-fac="fac-r"] .hx-plant[data-id="so-p1"]').count(), 1, "a plant is listed under every factor it belongs to");
    await body.locator('button.pill[data-by="fac-g"]').click();
    assert.match(await body.locator('.hx-fac[data-fac="#other"]').innerText(), /Tray 31/);
    await body.locator('.hx-fac[data-fac="fac-g"] .hx-plant[data-id="so-p1"]').click({ modifiers: ["Control"] });
    await page.locator('button.dtab[data-dtab="factors"]').click();
    await page.locator('button.dtab[data-dtab="plants"]').click();
    assert.equal(await body.locator('.hx-plant[data-id="so-p1"].on').count(), 1, "the pick is still there after leaving and coming back");
  });
});

test("e2e: in the factor boxes plain click opens, ctrl toggles (remembering the box), shift ranges within one factor, drag sweeps within one box", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openStructuredExperiment(page, base);
    const sel = () => page.evaluate(() => [...selection.values()].map((v: any) => [v.id, v.vias ?? null]));
    const g = page.locator('.hx-fac[data-fac="fac-g"]');

    await g.locator('.hx-plant[data-id="so-p1"]').click();
    await idle(page);
    assert.match(await page.locator("#selfChip").innerText(), /PB001/, "plain click opens the plant");
    assert.deepEqual(await sel(), [], "and selects nothing");
    await page.evaluate(() => openNode({ id: "exp-1", type: "experiment", label: "Trial" }));
    await idle(page);

    await g.locator('.hx-plant[data-id="so-p1"]').click({ modifiers: ["Control"] });
    assert.deepEqual(await sel(), [["so-p1", ["lv-g1"]]], "ctrl picks it, remembering the level box it was picked in");
    assert.equal(await page.locator('.hx-plant[data-id="so-p1"].on').count(), 1, "lit in that box");
    await page.locator('button.pill[data-by="fac-r"]').click();
    assert.equal(await page.locator('.hx-plant[data-id="so-p1"].also').count(), 1, "ringed in the other factor's box (shown after switching Group by)");
    await page.locator('button.pill[data-by="fac-g"]').click();
    await g.locator('.hx-plant[data-id="so-p1"]').click({ modifiers: ["Control"] });
    assert.deepEqual(await sel(), [], "ctrl on the same copy again deselects");

    await g.locator('.hx-plant[data-id="so-p1"]').click({ modifiers: ["Control"] });
    await g.locator('.hx-plant[data-id="so-p3"]').click({ modifiers: ["Shift"] });
    assert.deepEqual((await sel()).map((s) => s[0]), ["so-p1", "so-p2", "so-p3"], "shift ranges in reading order within the factor");
    await g.locator('.hx-head[data-id="lv-g2"]').click({ modifiers: ["Control"] });
    assert.ok((await sel()).some((s) => s[0] === "lv-g2"), "ctrl on a level header picks the level");
    await g.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
    assert.ok((await sel()).some((s) => s[0] === "fac-g"), "ctrl on a factor header picks the whole factor");

    await page.evaluate(() => { selection = new Map(); refreshLeftPane(); renderDetail(); renderActionbar(); });
    await page.locator('button.pill[data-by="fac-r"]').click(); // the Plants tab shows one factor at a time
    const r = page.locator('.hx-fac[data-fac="fac-r"]');
    const a = (await r.locator('.hx-plant[data-id="so-p1"]').boundingBox())!, b = (await r.locator('.hx-plant[data-id="so-p3"]').boundingBox())!;
    await page.mouse.move(a.x + 2, a.y + 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width - 2, b.y + b.height - 2, { steps: 6 });
    await page.mouse.up();
    assert.deepEqual(await sel(), [["so-p1", ["lv-r1"]], ["so-p2", ["lv-r1"]], ["so-p3", ["lv-r1"]]], "drag inside a box picks what it crosses, only in that factor");
  });
});

test("e2e: picking the same plant from two boxes makes the selection graph-only: the usual actions go, the way back is offered", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openStructuredExperiment(page, base);
    const g = page.locator('.hx-fac[data-fac="fac-g"]'), r = page.locator('.hx-fac[data-fac="fac-r"]');
    await g.locator('.hx-plant[data-id="so-p1"]').click({ modifiers: ["Control"] });
    assert.ok(await page.locator("#newBtn").count() > 0, "one pick: the usual actions");

    await page.locator('button.pill[data-by="fac-r"]').click(); // the Plants tab shows one factor at a time
    await r.locator('.hx-plant[data-id="so-p1"]').click({ modifiers: ["Control"] });
    assert.equal(await page.evaluate(() => selection.size), 1, "still one plant");
    assert.deepEqual(await page.evaluate(() => selection.get("so-p1").vias), ["lv-g1", "lv-r1"], "two instances");
    const text = (await page.locator("#actionbar").innerText()).replace(/\s+/g, " "); // the bar is a flex row: <b> parts land on their own lines
    assert.match(text, /2 picks/);
    assert.match(text, /1 plant/);
    assert.match(text, /PB001 is picked in GroupID: 1 and Replicate: 1/);
    assert.match(text, /only charts are available/i);
    assert.equal(await page.locator("#newBtn, #linkSelectionBtn, #visBtn").count(), 0, "no create/link/visibility in graph-only mode");

    await page.locator("#dropExtraBtn").click();
    assert.deepEqual(await page.evaluate(() => selection.get("so-p1").vias), ["lv-g1"], "extra picks dropped, the first kept");
    assert.ok(await page.locator("#newBtn").count() > 0, "the usual actions are back");
    assert.equal(await page.locator("#dropExtraBtn").count(), 0);
  });
});

test("e2e: the browser's back and forward (Alt+Left/Right, mouse buttons) walk through the pages you opened", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    const crumbs = async () => (await page.locator("#crumbs").innerText()).replace(/\s+/g, " ").trim();
    const first = await page.evaluate(() => ROOT[0].label), second = await page.evaluate(() => CATEGORY_ITEMS[ROOT[0].id][0].label);
    assert.equal(await crumbs(), "Graph");

    await page.evaluate(() => navigateTo([path[0], ROOT[0]]));
    await page.evaluate(() => navigateTo([path[0], ROOT[0], CATEGORY_ITEMS[ROOT[0].id][0]]));
    assert.equal(await crumbs(), `Graph › ${first} › ${second}`);

    await page.goBack();
    assert.equal(await crumbs(), `Graph › ${first}`, "back goes one page up");
    await page.goBack();
    assert.equal(await crumbs(), "Graph", "back again reaches the start");
    await page.goForward();
    assert.equal(await crumbs(), `Graph › ${first}`, "forward walks the same way");
    await page.evaluate(() => navigateTo([path[0]]));
    await page.goForward().catch(() => {});
    assert.equal(await crumbs(), "Graph", "a new page after going back drops the old forward trail");
  });
});

test("e2e: Plants tab shows one factor at a time (switchable, or None A-Z) and filters by name; the filter keeps its text across a pick", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openStructuredExperiment(page, base);
    const body = page.locator("#detailBody");
    assert.equal(await body.locator('.hx-fac[data-fac="fac-g"]').count(), 1, "the first factor is shown");
    assert.equal(await body.locator('.hx-fac[data-fac="fac-r"]').count(), 0, "not both at once");
    assert.equal(await body.locator('.hx-fac[data-fac="#other"]').count(), 1, "'Not in a factor' stays");

    await body.locator('button.pill[data-by="fac-r"]').click();
    assert.equal(await body.locator('.hx-fac[data-fac="fac-r"] .hx-level').count(), 1);
    await body.locator('button.pill[data-by="none"]').click();
    assert.deepEqual(await body.locator('.hx-fac[data-fac="#all"] .hx-plant').allInnerTexts(), ["PB001", "PB002", "PB003"], "None = every plant A-Z");

    await body.locator('input[data-filter="plants"]').fill("pb002");
    assert.deepEqual(await body.locator(".hx-plant").allInnerTexts(), ["PB002"], "filtered by name");
    await body.locator('button.pill[data-by="fac-g"]').click();
    assert.equal(await body.locator('.hx-fac[data-fac="fac-g"] .hx-level').count(), 1, "levels with no match are hidden");
    await body.locator(".hx-plant", { hasText: "PB002" }).first().click({ modifiers: ["Control"] });
    assert.equal(await body.locator('input[data-filter="plants"]').inputValue(), "pb002", "typed text survives the re-render a pick causes");
    await body.locator('input[data-filter="plants"]').fill("zzz");
    assert.match(await body.locator("#plantsBody").innerText(), /No plant matches/);
    await body.locator('input[data-filter="plants"]').fill("");
    assert.equal(await body.locator('.hx-fac[data-fac="fac-g"] .hx-plant').count(), 3, "clearing the filter restores everything");
  });
});

test("e2e: the Variables tab filters by name", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openStructuredExperiment(page, base, "variables");
    const body = page.locator("#detailBody");
    await body.locator('input[data-filter="variables"]').fill("zzz");
    assert.match(await body.locator("#variablesBody").innerText(), /No variable matches/);
    await body.locator('input[data-filter="variables"]').fill("height");
    assert.equal(await body.locator("#variablesBody .chip").count(), 1);
  });
});

test("e2e: the Overview lists factors with their levels; 'Pick plants' jumps to the Plants tab grouped by that factor, and a level's arrow to that level; Overview link goes back", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openStructuredExperiment(page, base, null);
    const body = page.locator("#detailBody");
    assert.equal(await body.locator(".ov-fac").count(), 2);
    assert.equal(await body.locator('.ov-fac[data-fac="fac-g"] .ov-levels .chip').count(), 2, "a chip per level");

    await body.locator('.ov-fac[data-fac="fac-g"] .ov-lv[title="GroupID: 2"] .chip').click({ modifiers: ["Control"] });
    assert.deepEqual(await page.evaluate(() => [...selection.keys()]), ["lv-g2"], "a level chip picks the level, like any chip");

    await body.locator('.ov-fac[data-fac="fac-g"] .ov-fac-head .chip').click({ modifiers: ["Control"] });
    assert.deepEqual(await page.evaluate(() => [...selection.values()].map((v: any) => [v.id, v.type])), [["lv-g2", "factor_level"], ["fac-g", "factor"]], "the factor name is a chip too: ctrl picks the whole factor");
    await body.locator('.ov-fac[data-fac="fac-g"] .ov-fac-head .chip').click({ modifiers: ["Control"] });
    assert.deepEqual(await page.evaluate(() => [...selection.keys()]), ["lv-g2"], "ctrl again unpicks it");

    await body.locator('.ov-fac[data-fac="fac-r"] button.go-plants:not([data-level])').click();
    assert.match((await page.locator("button.dtab.on").innerText()).trim(), /^Plants/);
    assert.equal(await body.locator('.hx-fac[data-fac="fac-r"]').count(), 1, "grouped by the factor whose button was pressed");
    assert.deepEqual(await page.evaluate(() => [...selection.keys()]), ["lv-g2"], "the selection survived the jump");

    await body.locator('button[data-dtab="overview"]').first().click();
    await body.locator('.ov-fac[data-fac="fac-g"] button.go-plants[data-level="lv-g2"]').click();
    assert.equal(await body.locator('.hx-fac[data-fac="fac-g"]').count(), 1);
    assert.equal(await body.locator('.hx-level[data-level="lv-g2"].flash').count(), 1, "the level's box is highlighted");
  });
});

test("e2e: tab switches and 'Pick plants' on an experiment are steps in Back / Forward", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openStructuredExperiment(page, base, null);
    const body = page.locator("#detailBody");
    const tab = async () => (await page.locator("button.dtab.on").innerText()).trim().split(/\s/)[0];
    assert.equal(await tab(), "Overview");
    await body.locator('.ov-fac[data-fac="fac-r"] button.go-plants:not([data-level])').click();
    assert.equal(await tab(), "Plants");
    assert.equal(await body.locator('.hx-fac[data-fac="fac-r"]').count(), 1);
    await page.goBack();
    await idle(page);
    assert.equal(await tab(), "Overview", "Alt+Left leaves the plants and stays on the experiment");
    await page.goForward();
    await idle(page);
    assert.equal(await tab(), "Plants");
    assert.equal(await body.locator('.hx-fac[data-fac="fac-r"]').count(), 1, "Alt+Right restores the grouping too");
  });
});

test("e2e: on the Overview, shift-click on a factor's level chips picks the range within that factor (labels without the count); across factors it falls back to a plain pick", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openStructuredExperiment(page, base, null);
    const body = page.locator("#detailBody");
    const sel = () => page.evaluate(() => [...selection.values()].map((v: any) => [v.id, v.label]));
    const g = (n: number) => body.locator(`.ov-fac[data-fac="fac-g"] .ov-lv[title="GroupID: ${n}"] .chip`);

    await g(1).click({ modifiers: ["Control"] });
    await g(2).click({ modifiers: ["Shift"] });
    assert.deepEqual(await sel(), [["lv-g1", "GroupID: 1"], ["lv-g2", "GroupID: 2"]], "the range, with clean labels");

    await page.evaluate(() => { selection = new Map(); refreshLeftPane(); renderDetail(); renderActionbar(); });
    await g(2).click({ modifiers: ["Shift"] });
    assert.deepEqual((await sel()).map((s) => s[0]), ["lv-g2"], "shift with no anchor just picks that level");

    await body.locator('.ov-fac[data-fac="fac-r"] .ov-lv[title="Replicate: 1"] .chip').click({ modifiers: ["Shift"] });
    assert.deepEqual((await sel()).map((s) => s[0]).sort(), ["lv-g2", "lv-r1"], "across factors it adds just that level instead of a nonsense range");
  });
});

test("e2e: the graph-only bar names the 'None (A-Z)' view properly, and tiles carry their full name as a hover title", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openStructuredExperiment(page, base);
    const body = page.locator("#detailBody");
    assert.equal(await body.locator('.hx-plant[data-id="so-p1"]').first().getAttribute("title"), "PB001", "a tile's title is its full name");
    await body.locator('.hx-fac[data-fac="fac-g"] .hx-plant[data-id="so-p1"]').click({ modifiers: ["Control"] });
    await body.locator('button.pill[data-by="none"]').click();
    await body.locator('.hx-fac[data-fac="#all"] .hx-plant[data-id="so-p1"]').click({ modifiers: ["Control"] });
    const text = (await page.locator("#actionbar").innerText()).replace(/\s+/g, " ");
    assert.match(text, /PB001 is picked in GroupID: 1 and All plants/);
    assert.doesNotMatch(text, /#all/);
    await page.locator('button.dtab[data-dtab="overview"]').click();
    assert.equal(await body.locator('.ov-lv[title="GroupID: 1"]').getAttribute("title"), "GroupID: 1", "an Overview level cell has its full label as a title (its text drops the factor name the card already shows)");
  });
});

test("e2e: on the Variables tab, shift-click picks the range of the listed (filtered) variables; labels carry no count", async () => {
  const extra = [{ id: "var-2", label: "Leaf Area", count: 3 }, { id: "var-3", label: "Plant Height Max", count: 5 }, { id: "var-4", label: "NDVI", count: 7 }];
  STRUCT.variables.push(...extra);
  try {
    await withServerAndBrowser(async (base, page) => {
      await openStructuredExperiment(page, base, "variables");
      const body = page.locator("#detailBody");
      const sel = () => page.evaluate(() => [...selection.values()].map((v: any) => [v.id, v.label, v.type]));
      const listed = () => body.locator("#variablesBody .chip").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.openid));
      const chip = (label: string) => body.locator("#variablesBody .chip", { hasText: label });

      await chip("Plant Height").first().click({ modifiers: ["Control"] });
      await chip("NDVI").click({ modifiers: ["Shift"] });
      let order = await listed();
      let a = order.indexOf("var-1"), z = order.indexOf("var-4");
      assert.deepEqual((await sel()).map((s) => s[0]), order.slice(Math.min(a, z), Math.max(a, z) + 1), "the range between the two, in listed order");
      assert.ok((await sel()).every((s) => s[2] === "variable" && !String(s[1]).includes("·")), "variable items with clean labels");

      await page.evaluate(() => { selection = new Map(); refreshLeftPane(); renderDetail(); renderActionbar(); });
      await body.locator('input[data-filter="variables"]').fill("a");
      await chip("Leaf Area").click({ modifiers: ["Control"] });
      await chip("Plant Height Max").click({ modifiers: ["Shift"] });
      order = await listed();
      a = order.indexOf("var-2"); z = order.indexOf("var-3");
      assert.deepEqual((await sel()).map((s) => s[0]), order.slice(Math.min(a, z), Math.max(a, z) + 1), "only what is listed after filtering");
    });
  } finally {
    STRUCT.variables.length -= extra.length;
  }
});

const OV = (name: string, base: number) => ({
  variable: { id: name, name, unit: "mm" },
  columns: [{ key: "2025-10-22", times: ["10:00"] }, { key: "2025-10-23", times: ["10:00"] }, { key: "2025-10-24", times: ["10:00"] }],
  plants: [1, 2, 3].map((n) => ({ id: `so-p${n}`, values: [{ v: base + n, at: "10:00" }, { v: base * 2 + n * 2, at: "10:00" }, n === 3 ? null : { v: base * 3 + n * 3, at: "10:00" }] })),
});
async function routeOverview(page: import("playwright").Page, seen: string[] = []) {
  await page.route("**/api/experiment-overview*", (r) => {
    const v = new URL(r.request().url()).searchParams.get("variable")!;
    seen.push(v);
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(OV(v, v === "var-1" ? 10 : 100)) });
  });
}
async function withTwoVariables(fn: () => Promise<void>) {
  STRUCT.variables.push({ id: "var-2", label: "NDVI", count: 9 });
  try { await fn(); } finally { STRUCT.variables.length = 1; }
}

test("e2e: the address IS the share link: it rebuilds the exact state, also after a reload: page, picks, grid toggles, the open chart window with its own toggles", async () => {
  await withTwoVariables(async () => {
    await withServerAndBrowser(async (base, page) => {
      await routeOverview(page, []);
      await openStructuredExperiment(page, base, "variables");
      await page.locator("#variablesBody .chip", { hasText: "NDVI" }).click({ modifiers: ["Control"] });
      await page.locator('button.dtab[data-dtab="plants"]').click();
      await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
      await page.locator("#showGridBtn").click();
      const grid = page.locator("#chartGrid");
      await grid.locator(".g-chart").first().waitFor();
      await grid.locator("#gridStats").check();
      await grid.locator("#gridOverlay").check();
      await grid.locator("#gridOverlay").uncheck();
      await grid.locator(".g-chart").first().click();
      const detail = page.locator("#chartDetail");
      await detail.locator(".g-plant").first().waitFor();
      await detail.locator(".g-plant").first().click(); // highlight a line
      await detail.locator("td.obs").first().click(); // pick an observation
      await detail.locator(".g-dstats").uncheck();

      await page.evaluate(() => syncUrl()); // (the page does this a moment after every change)
      const link = await page.evaluate(() => location.href);
      assert.match(link, /#browse&s=[\w-]+$/);
      await page.goto("about:blank");
      await page.goto(link);
      await page.locator("#chartDetail .g-plant").first().waitFor();
      await page.evaluate(() => syncUrl());
      assert.equal(await page.evaluate(() => location.href), link, "the opened state writes the same address back");
      assert.equal(await page.locator("#chartGrid #gridStats").isChecked(), true, "grid toggle restored");
      assert.equal(await page.locator("#chartGrid #gridOverlay").isChecked(), false);
      assert.match(await page.locator("#chartGrid .g-title").innerText(), /NDVI/);
      assert.equal(await page.locator("#chartDetail .g-dstats").isChecked(), false, "the chart window's own toggle");
      assert.equal(await page.locator("#chartDetail .g-plant.on").count(), 1, "the highlighted plant");
      assert.equal(await page.locator("#chartDetail td.obs.sel").count(), 1, "the picked observation");
      assert.deepEqual(await page.evaluate(() => [...selection.keys()].sort()), ["fac-g", "var-2"].sort());
    });
  });
});

test("e2e: the logo and title go to Overview; Browse in the navbar starts at the root", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    assert.notEqual((await page.locator("#crumbs").innerText()).replace(/\s+/g, " ").trim(), "Graph");
    await page.locator(".masthead .brand").click();
    await page.waitForFunction(() => document.body.dataset.view === "overview");
    await page.locator('#mainnav a[href="#browse"]').click();
    await idle(page);
    assert.equal(await page.evaluate(() => document.body.dataset.view), "browse");
    assert.equal((await page.locator("#crumbs").innerText()).replace(/\s+/g, " ").trim(), "Graph", "Browse opens at the root, not where you left off");
  });
});

test("e2e: a hostile share link is refused, not rendered", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    const evil = await page.evaluate(async () => {
      const st = stateNow();
      st.path = [...st.path, { id: "x", type: "<img src=x onerror=window.__pwned=1>", label: "x" }];
      return `#browse&s=${await pack(st)}`;
    });
    await page.goto("about:blank");
    await page.goto(base + "/" + evil);
    await page.locator("#toast.show").waitFor();
    assert.equal(await page.evaluate(() => (window as any).__pwned), undefined);
    assert.match(await page.locator("#toast").innerText(), /could not be opened/);
  });
});

test("e2e: Show chart grid appears once a variable and something chartable are picked; the grid has a row per factor, a chart per level, and pages per variable", async () => {
  await withTwoVariables(async () => {
    await withServerAndBrowser(async (base, page) => {
      const seen: string[] = [];
      await routeOverview(page, seen);
      await openStructuredExperiment(page, base, "variables");
      assert.equal(await page.locator("#showGridBtn").count(), 0, "nothing picked yet");
      await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
      await page.locator("#variablesBody .chip", { hasText: "NDVI" }).click({ modifiers: ["Control"] });
      assert.match((await page.locator("#actionbar").innerText()).replace(/\s+/g, " "), /Pick plants, levels or a factor/, "a variable but nothing to chart: says what to pick");
      await page.locator('button.dtab[data-dtab="plants"]').click();
      await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
      assert.doesNotMatch((await page.locator("#actionbar").innerText()).replace(/\s+/g, " "), /can't be linked/, "a chartable selection is not told it can't be linked");
      await page.locator("#showGridBtn").click();

      const grid = page.locator("#chartGrid");
      await grid.locator(".g-chart").first().waitFor();
      assert.equal(await grid.locator(".g-row").count(), 1);
      assert.match(await grid.locator(".g-row").first().innerText(), /GroupID/);
      assert.equal(await grid.locator(".g-chart").count(), 2, "a chart per level of the picked factor");
      assert.equal(await grid.locator(".g-chart").first().locator(".g-line").count(), 2, "its plants as thin lines");
      assert.equal(await grid.locator(".g-chart").first().locator(".g-mean").count(), 0, "no bold mean line unless statistics is on");
      assert.match(await grid.locator(".g-title").innerText(), /Plant Height/);

      await grid.locator("#gridNext").click();
      await grid.locator(".g-title", { hasText: "NDVI" }).waitFor();
      assert.deepEqual(seen, ["var-2", "var-1"], "the Overview chart reads its start variable (NDVI, first by name) when the page opens; the grid reads the other when paged to; each is fetched once");
      await grid.locator("#gridPrev").click();
      await grid.locator(".g-title", { hasText: "Plant Height" }).waitFor();
      assert.deepEqual(seen, ["var-2", "var-1"], "paging back reuses the cache");
      await grid.locator(".g-title").click();
      await page.keyboard.press("ArrowRight");
      await grid.locator(".g-title", { hasText: "NDVI" }).waitFor();
      await page.keyboard.press("ArrowLeft");
      await grid.locator(".g-title", { hasText: "Plant Height" }).waitFor();
    });
  });
});

test("e2e: the grid window adapts to the number of charts (one chart is drawn large, two wide, never past the screen)", async () => {
  await withServerAndBrowser(async (base, page) => {
    await routeOverview(page);
    await openStructuredExperiment(page, base, "variables");
    await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
    await page.locator('button.dtab[data-dtab="plants"]').click();
    await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
    await page.locator("#showGridBtn").click();
    const grid = page.locator("#chartGrid");
    await grid.locator(".g-chart").first().waitFor();
    const size = () => page.evaluate(() => { const d = document.getElementById("chartGrid")!; const c = d.querySelector(".g-chart")!.getBoundingClientRect(); return { dlg: d.getBoundingClientRect().width, chart: c.width, k: d.style.getPropertyValue("--k") }; });
    const two = await size();
    assert.ok(two.dlg < (await page.evaluate(() => innerWidth)) * 0.96, "the window shrinks to its content");
    await grid.locator("#gridClose").click();
    await page.evaluate(() => { selection = new Map([...selection].filter(([k]) => k === "var-1")); refreshLeftPane(); renderDetail(); renderActionbar(); });
    await page.locator('.hx-head[data-id="lv-g2"]').click({ modifiers: ["Control"] });
    await page.locator("#showGridBtn").click();
    await grid.locator(".g-chart").first().waitFor();
    assert.equal(await grid.locator(".g-chart").count(), 1);
    const one = await size();
    assert.ok(one.chart > two.chart, "a lone chart is larger than one among two");
  });
});

test("e2e: the statistics toggle draws a mean ± SD band and fades the plant lines; a group of one plant has no band", async () => {
  await withServerAndBrowser(async (base, page) => {
    await routeOverview(page);
    await openStructuredExperiment(page, base, "variables");
    await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
    await page.locator('button.dtab[data-dtab="plants"]').click();
    await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
    await page.locator("#showGridBtn").click();
    const grid = page.locator("#chartGrid");
    await grid.locator(".g-chart").first().waitFor();
    assert.equal(await grid.locator(".g-band").count(), 0, "off by default");
    await grid.locator("#gridStats").check();
    assert.equal(await grid.locator(".g-chart").first().locator(".g-band").count(), 1, "level 1 has 2 plants: a band");
    assert.equal(await grid.locator(".g-chart").nth(1).locator(".g-band").count(), 0, "level 2 has 1 plant: SD is null, no band");
    assert.equal(await grid.locator(".g-line").count(), 0, "with statistics on the individual observations are hidden, only mean and band remain");
    assert.equal(await grid.locator(".g-mean").count(), 2, "the mean lines stay");
    await grid.locator("#gridStats").uncheck();
    assert.equal(await grid.locator(".g-line").count(), 3, "and they come back when statistics is off");
  });
});

test("e2e: a standalone plant and a plant picked in a level box get their charts; empty values say so; hover names the scan", async () => {
  await withServerAndBrowser(async (base, page) => {
    await routeOverview(page);
    await openStructuredExperiment(page, base, "variables");
    await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
    await page.locator('button.dtab[data-dtab="plants"]').click();
    await page.locator('.hx-fac[data-fac="fac-g"] .hx-plant[data-id="so-p1"]').click({ modifiers: ["Control"] });
    await page.locator('.hx-fac[data-fac="#other"] .hx-plant').first().click({ modifiers: ["Control"] });
    await page.locator("#showGridBtn").click();
    const grid = page.locator("#chartGrid");
    await grid.locator(".g-chart").first().waitFor();
    assert.deepEqual(await grid.locator(".g-row").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.row)), ["GroupID", "Plants"]);
    assert.match(await grid.locator('.g-chart[data-key="plant:so-t1"]').innerText(), /no values/i, "the tray has none for this variable");
    const plot = grid.locator('.g-chart[data-key="lv-g1:picked"] .g-plot');
    const box = (await plot.boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    assert.match(await plot.locator(".g-tip").innerText(), /22 Oct 2025/);
  });
});

test("e2e: clicking a chart opens its numbers: the observations (scan x plant), and the plants of the group (click highlights, ctrl hides)", async () => {
  await withServerAndBrowser(async (base, page) => {
    await routeOverview(page);
    await openStructuredExperiment(page, base, "variables");
    await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
    await page.locator('button.dtab[data-dtab="plants"]').click();
    await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
    await page.locator("#showGridBtn").click();
    const grid = page.locator("#chartGrid");
    await grid.locator(".g-chart").first().waitFor();
    await grid.locator('.g-chart[data-key="lv-g1"] .g-ct').click();
    const d = page.locator("#chartDetail");
    await d.waitFor();
    const text = (await d.innerText()).replace(/\s+/g, " ");
    assert.match(text, /GroupID: 1/);
    assert.match(text, /22 Oct 2025 11 12/, "scan row: the actual observations of both plants (11 and 12), not their mean");
    assert.match(text, /24 Oct 2025 33 36/);
    assert.doesNotMatch(await d.locator(".obs-table").innerText(), /Mean|SD/, "mean and SD are not in the list");
    const plot = d.locator(".g-plot");
    const box = (await plot.boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    assert.match(await plot.locator(".g-tip").innerText(), /mean 11\.5 ± 0\.7071 \(n=2\)/, "mean ± SD shows when hovering the chart");
    assert.equal(await d.locator("button.g-plant").count(), 2);
    await d.locator('button.g-plant[data-id="so-p1"]').click();
    assert.equal(await d.locator(".g-line.em").count(), 1, "click highlights that plant's line");
    await d.locator('button.g-plant[data-id="so-p2"]').click({ modifiers: ["Control"] });
    assert.equal(await d.locator(".g-line").count(), 1, "ctrl hides a plant's line");
    await d.locator("button.g-close").click();
    await idle(page);
    assert.equal(await page.locator("#chartDetail").count(), 0);
    assert.equal(await page.locator("#chartGrid").count(), 1, "the grid is still there behind it");
  });
});

test("e2e: the chart detail: statistics toggle, observations can be picked into a scatter, full screen, resizable", async () => {
  await withServerAndBrowser(async (base, page) => {
    await routeOverview(page);
    await openStructuredExperiment(page, base, "variables");
    await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
    await page.locator('button.dtab[data-dtab="plants"]').click();
    await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
    await page.locator("#showGridBtn").click();
    await page.locator('#chartGrid .g-chart[data-key="lv-g1"] .g-ct').click();
    const d = page.locator("#chartDetail");
    await d.waitFor();
    assert.equal(await d.locator(".g-band").count(), 1, "statistics on by default");
    assert.equal(await d.locator(".g-line").count(), 2, "and the plants' own lines stay");
    await d.locator(".g-dstats").uncheck();
    assert.equal(await d.locator(".g-band").count(), 0);
    assert.equal(await d.locator(".g-line").count(), 2);
    await d.locator(".g-dstats").check();

    assert.equal(await d.evaluate((el) => getComputedStyle(el).resize), "both", "the window can be resized");
    const cell = (p: number, c: number) => d.locator(`td.obs[data-p="${p}"][data-c="${c}"]`);
    await cell(0, 0).click();
    assert.equal(await d.locator(".g-obs").count(), 1, "one picked observation is drawn as a point");
    assert.equal(await d.locator(".g-mean").count(), 0, "a scatter shows just the picked points");
    await cell(1, 1).click({ modifiers: ["Control"] });
    assert.equal(await d.locator(".g-obs").count(), 2, "ctrl adds");
    assert.equal(await d.locator(".g-mean").count(), 1, "the statistics are of the picked observations: their mean per scan");
    await d.locator(".g-dstats").uncheck();
    assert.equal(await d.locator(".g-mean").count(), 0, "and the toggle still works with observations picked");
    await d.locator(".g-dstats").check();
    await cell(1, 2).click({ modifiers: ["Shift"] });
    assert.equal(await d.locator("td.obs.sel").count(), 2, "shift picks the range from the last click: plant 2, scans 2 to 3");
    await d.locator('th.obs-row[data-c="0"]').click();
    assert.equal(await d.locator("td.obs.sel").count(), 2, "a scan name picks that scan's observations of every plant");
    await d.locator(".obs-clear").click();
    assert.equal(await d.locator(".g-obs").count(), 0);
    assert.ok(await d.locator(".g-mean").count() > 0, "clearing brings the mean back");

    const th = (await d.locator('th.obs-col[data-p="0"]').boundingBox())!, td = (await cell(0, 0).boundingBox())!;
    assert.ok(Math.abs((th.x + th.width) - (td.x + td.width)) < 1, "a plant's name sits over its column of values, not beside it");
    for (const sel of [".chart-detail", ".grid-dialog"]) {
      const rs = await page.evaluate((q) => getComputedStyle(document.querySelector(q)!).resize, sel);
      assert.equal(rs, "both", `${sel} can be resized`);
    }

    const plot = d.locator(".g-plot"), pb = (await plot.boundingBox())!;
    const lineY = await d.locator('.g-line[data-id="so-p1"]').evaluate((el) => Number(el.getAttribute("points")!.split(" ")[0].split(",")[1]));
    await page.mouse.move(pb.x + pb.width * 0.03, pb.y + pb.height * lineY / 100);
    assert.equal(await d.locator(".g-line.hov").count(), 1, "hovering on a line highlights just that line");
    assert.equal(await d.locator(".g-line.hov").getAttribute("data-id"), "so-p1");
    assert.match(await plot.locator(".g-tip").innerText(), /^PB001 · 22 Oct 2025 · 11 mm$/, "and names the plant with its value");

    const h1 = (await d.locator(".g-plot").boundingBox())!.height;
    await d.locator("#detailPlot").click();
    assert.equal(await d.evaluate((el) => el.classList.contains("full")), true, "clicking the chart goes full screen");
    assert.ok((await d.locator(".g-plot").boundingBox())!.height > h1, "and the chart grows");
    await d.locator("#detailPlot").click();
    assert.equal(await d.evaluate((el) => el.classList.contains("full")), false, "click again to leave");
  });
});

test("e2e: an empty chart does not open a detail dialog", async () => {
  await withServerAndBrowser(async (base, page) => {
    await routeOverview(page);
    await openStructuredExperiment(page, base, "variables");
    await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
    await page.locator('button.dtab[data-dtab="plants"]').click();
    await page.locator('.hx-fac[data-fac="#other"] .hx-plant').first().click({ modifiers: ["Control"] });
    await page.locator("#showGridBtn").click();
    const grid = page.locator("#chartGrid");
    await grid.locator('.g-chart[data-key="plant:so-t1"]').click();
    assert.equal(await page.locator("#chartDetail").count(), 0);
  });
});


test("e2e: the chart grid works when the experiment page was opened as a local view (the arrow), not only from the breadcrumb path", async () => {
  await withServerAndBrowser(async (base, page) => {
    await routeOverview(page);
    await openStructuredExperiment(page, base, null);
    await page.evaluate(() => { path = [path[0]]; detailPath = [{ id: "exp-1", type: "experiment", label: "Trial" }]; renderDetail(); renderActionbar(); });
    await page.locator('button.dtab[data-dtab="variables"]').click();
    await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
    await page.locator('button.dtab[data-dtab="plants"]').click();
    await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
    await page.locator("#showGridBtn").click();
    await page.locator("#chartGrid .g-chart").first().waitFor();
    assert.equal(await page.locator("#chartGrid .g-chart").count(), 2, "charts of the experiment on screen");
  });
});


test("e2e: the chart windows are part of Back / Forward: each opens as a step, Alt+Left closes it, Alt+Right opens it again", async () => {
  await withServerAndBrowser(async (base, page) => {
    await routeOverview(page);
    await openStructuredExperiment(page, base, "variables");
    await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
    await page.locator('button.dtab[data-dtab="plants"]').click();
    await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
    await page.locator("#showGridBtn").click();
    await page.locator('#chartGrid .g-chart[data-key="lv-g1"] .g-ct').click();
    await page.locator("#chartDetail").waitFor();
    await page.goBack();
    await page.waitForFunction(() => !document.getElementById("chartDetail"));
    assert.equal(await page.locator("#chartGrid").isVisible(), true, "back from a chart's detail: the grid is still there");
    await page.goBack();
    await page.waitForFunction(() => !document.getElementById("chartGrid"));
    await page.goForward();
    await page.locator("#chartGrid .g-chart").first().waitFor();
    await page.goForward();
    await page.locator("#chartDetail").waitFor();
    const n = await page.evaluate(() => history.state.n);
    await page.locator("#chartDetail .g-close").click();
    await page.waitForFunction((x) => history.state.n === x + 1 && !document.getElementById("chartDetail"), n);
    assert.equal(await page.locator("#chartGrid").isVisible(), true, "closing is an action of its own: a new state, the grid stays");
    await page.goBack();
    await page.locator("#chartDetail").waitFor();
    assert.equal(await page.evaluate(() => history.state.n), n, "so Alt+Left after closing a chart opens it again");
    await page.goForward();
    await page.waitForFunction(() => !document.getElementById("chartDetail"));
    await page.locator("#gridClose").click();
    await page.waitForFunction(() => !document.getElementById("chartGrid"));
    await page.goBack();
    await page.locator("#chartGrid .g-chart").first().waitFor();
  });
});

test("e2e: highlighted plants stay visible with statistics on", async () => {
  await withServerAndBrowser(async (base, page) => {
    await routeOverview(page);
    await openStructuredExperiment(page, base, "variables");
    await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
    await page.locator('button.dtab[data-dtab="plants"]').click();
    await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
    await page.locator("#showGridBtn").click();
    await page.locator('#chartGrid .g-chart[data-key="lv-g1"] .g-ct').click();
    const d = page.locator("#chartDetail");
    await d.locator(".g-plant").first().click();
    assert.equal(await d.locator(".g-line.em").evaluate((el) => getComputedStyle(el).opacity), "1", "the highlighted plant is not faded with the others");
    assert.equal(await d.locator(".g-plot svg").evaluate((svg) => svg.lastElementChild!.classList.contains("em")), true, "and is drawn on top of the band");
  });
});

test("e2e: in a chart's detail a plant is highlighted or hidden, never both; the toggles explain themselves on hover", async () => {
  await withServerAndBrowser(async (base, page) => {
    await routeOverview(page);
    await openStructuredExperiment(page, base, "variables");
    await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
    await page.locator('button.dtab[data-dtab="plants"]').click();
    await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
    await page.locator("#showGridBtn").click();
    for (const id of ["gridOverlay", "gridNorm", "gridShared", "gridStats"]) assert.ok((await page.locator(`#${id}`).locator("xpath=..").getAttribute("data-tip"))!.length > 20, `${id} has an explanation`);
    await page.locator('#chartGrid .g-chart[data-key="lv-g1"] .g-ct').click();
    const b = page.locator("#chartDetail .g-plant").first();
    await b.click();
    assert.equal(await b.evaluate((el) => el.classList.contains("on")), true);
    await b.click({ modifiers: ["Control"] });
    assert.deepEqual(await b.evaluate((el) => [el.classList.contains("on"), el.classList.contains("off")]), [false, true], "hiding a highlighted plant takes the highlight off");
    await b.click();
    assert.deepEqual(await b.evaluate((el) => [el.classList.contains("on"), el.classList.contains("off")]), [true, false], "highlighting a hidden plant shows it again");
  });
});

test("e2e: the chart detail dialog can open the level or plant it shows", async () => {
  await withServerAndBrowser(async (base, page) => {
    await routeOverview(page);
    await openStructuredExperiment(page, base, "variables");
    await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
    await page.locator('button.dtab[data-dtab="plants"]').click();
    await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
    await page.locator("#showGridBtn").click();
    await page.locator('#chartGrid .g-chart[data-key="lv-g1"] .g-ct').click();
    await page.locator("#chartDetail button.g-open").click();
    await idle(page);
    assert.equal(await page.locator("#chartDetail").count(), 0, "the dialogs close");
    assert.equal(await page.locator("#chartGrid").count(), 0);
    assert.match(await page.locator("#selfChip").innerText(), /GroupID: 1/, "and the level's page is open");
    await page.goBack();
    await idle(page);
    assert.doesNotMatch(await page.locator("#selfChip").innerText(), /GroupID: 1/, "Alt+Left goes back to the experiment's page");
    await page.locator("#chartGrid").waitFor();
    assert.equal(await page.locator("#chartGrid .g-chart").count() > 0, true, "and the charts are open again");
  });
});

test("e2e: scans that only differ by clock time show their time in the hover", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/experiment-overview*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      variable: { id: "var-1", name: "Plant Height", unit: "mm" },
      columns: [{ key: "2025-10-22T10:00", times: ["10:00"] }, { key: "2025-10-22T15:30", times: ["15:30"] }],
      plants: [{ id: "so-p1", values: [{ v: 1, at: "10:00" }, { v: 2, at: "15:30" }] }, { id: "so-p2", values: [{ v: 2, at: "10:00" }, { v: 3, at: "15:30" }] }, { id: "so-p3", values: [null, null] }],
    }) }));
    await openStructuredExperiment(page, base, "variables");
    await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
    await page.locator('button.dtab[data-dtab="plants"]').click();
    await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
    await page.locator("#showGridBtn").click();
    const plot = page.locator('#chartGrid .g-chart[data-key="lv-g1"] .g-plot');
    await plot.waitFor();
    const box = (await plot.boundingBox())!;
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
    assert.match(await plot.locator(".g-tip").innerText(), /22 Oct 2025 15:30/);
  });
});

test("e2e: the Overview asks for variables until some are chosen with the picker, then lists them as a selectable grid (ctrl and shift pick), links to the rest, keeps the how-charts help; there is no chart builder", async () => {
  const extra = Array.from({ length: 9 }, (_, i) => ({ id: `var-x${i}`, label: `Extra ${i}`, count: i + 1 }));
  STRUCT.variables.push(...extra);
  try {
    await withServerAndBrowser(async (base, page) => {
      await openStructuredExperiment(page, base, null);
      const body = page.locator("#detailBody");
      assert.equal(await body.locator("#cbShow, #cbVariable").count(), 0, "no chart builder");
      assert.match((await body.locator(".rel-label .tip").getAttribute("title"))!, /Show chart grid/);
      assert.equal(await body.locator(".var-grid .chip").count(), 0, "nothing is chosen for you");
      assert.match(await body.locator(".meas-empty").innerText(), /10 variables measured here/);
      assert.equal(await body.locator("button.go-vars").count(), 0, "no Show all button: the Variables tab is right above");
      await body.locator(".var-pick").click();
      const dlg = page.locator("dialog.var-picker");
      for (const n of [0, 1, 2]) await dlg.locator(".vp-item", { hasText: `Extra ${n}` }).click({ modifiers: n ? ["Control"] : [] }); // a click chooses one, Ctrl+click adds
      assert.equal(await dlg.locator(".vp-head", { hasText: "Chosen (3)" }).count(), 1);
      await page.keyboard.press("Escape");
      await dlg.waitFor({ state: "detached" });
      await idle(page);
      assert.equal(await body.locator(".var-grid .chip").count(), 3, "the three chosen");

      const sel = () => page.evaluate(() => [...selection.values()].map((v: any) => v.id));
      await body.locator(".var-grid .chip").nth(0).click({ modifiers: ["Control"] });
      await body.locator(".var-grid .chip").nth(2).click({ modifiers: ["Shift"] });
      assert.equal((await sel()).length, 3, "ctrl then shift picks the range of listed variables, as on the Variables tab");

      await page.locator('button.dtab[data-dtab="variables"]').click();
      assert.match((await page.locator("button.dtab.on").innerText()).trim(), /^Variables/);
      assert.equal(await body.locator("#variablesBody .chip").count(), 10);
    });
  } finally {
    STRUCT.variables.length -= extra.length;
  }
});

async function openGridFor(page: import("playwright").Page, base: string) {
  await routeOverview(page);
  await openStructuredExperiment(page, base, "variables");
  await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
  await page.locator('button.dtab[data-dtab="plants"]').click();
  await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
  await page.locator("#showGridBtn").click();
  await page.locator("#chartGrid .g-chart").first().waitFor();
}

test("e2e: the charts fill the chart window and follow the window's size (no size buttons); the settings are remembered", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openGridFor(page, base);
    const grid = page.locator("#chartGrid");
    assert.equal(await grid.locator("[data-size]").count(), 0, "no S / M / L");
    const width = async () => Math.round((await grid.locator(".g-plot").first().boundingBox())!.width);
    await page.setViewportSize({ width: 1800, height: 1000 });
    const wide = await width();
    await page.setViewportSize({ width: 1100, height: 800 });
    await page.waitForFunction((w) => Math.round(document.querySelector("#chartGrid .g-plot")!.getBoundingClientRect().width) !== w, wide);
    const narrow = await width();
    assert.notEqual(narrow, wide, "the charts are laid out again for the smaller window");
    await page.waitForFunction(() => { const b = document.querySelector("#chartGrid .g-plot")!.getBoundingClientRect(); return b.height >= 110 && b.bottom < innerHeight; });
    const box = (await grid.locator(".g-plot").first().boundingBox())!;
    assert.ok(box.height >= 110 && box.y + box.height < 800, `a chart is tall enough to read and fits the window (${JSON.stringify(box)})`);
    await page.setViewportSize({ width: 1100, height: 1300 });
    await page.waitForFunction((h) => Math.round(document.querySelector("#chartGrid .g-plot")!.getBoundingClientRect().height) !== h, Math.round(box.height));
    assert.ok((await grid.locator(".g-plot").first().boundingBox())!.height > box.height, "and uses more of a taller window");

    await grid.locator("#gridStats").check();
    const saved = JSON.parse(await page.evaluate(() => localStorage.getItem("ge.grid") ?? "null"));
    assert.deepEqual(saved, { sharedY: true, stats: true, overlay: false, norm: false });
  });
});

test("e2e: saved grid settings are applied when the grid opens", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.addInitScript(() => localStorage.setItem("ge.grid", JSON.stringify({ sharedY: false, stats: true, overlay: false })));
    await openGridFor(page, base);
    const grid = page.locator("#chartGrid");
    assert.equal(await grid.locator("#gridStats").isChecked(), true);
    assert.equal(await grid.locator("#gridShared").isChecked(), false);
  });
});

test("e2e: '% of first scan' redraws every chart relative to each plant's first scan, and is remembered", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openGridFor(page, base);
    const grid = page.locator("#chartGrid");
    const yh = () => grid.locator('.g-chart[data-key="lv-g1"] .g-yh').innerText();
    assert.match(await yh(), /^36 mm$/);
    await grid.locator("#gridNorm").check();
    await page.waitForFunction(() => /first scan/.test(document.querySelector('#chartGrid .g-chart[data-key="lv-g1"] .g-yh')?.textContent ?? ""));
    assert.match(await yh(), /first scan/, "the scale is now in % of the first scan");
    assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("ge.grid") ?? "null")).norm, true);
    await grid.locator("#gridNorm").uncheck();
    await page.waitForFunction(() => /36 mm/.test(document.querySelector('#chartGrid .g-chart[data-key="lv-g1"] .g-yh')?.textContent ?? ""));
  });
});

test("e2e: every chart has a scale: the y range (with the unit) and the first and last scan dates", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openGridFor(page, base);
    const chart = page.locator('#chartGrid .g-chart[data-key="lv-g1"]');
    assert.match(await chart.locator(".g-yh").innerText(), /^36 mm$/, "top of the y-axis: the highest value in the grid, with the unit");
    assert.equal((await chart.locator(".g-yl").innerText()).trim(), "11 mm", "bottom of the y-axis, with the unit too");
    const x = (await chart.locator(".g-xa").innerText()).replace(/\s+/g, " ");
    assert.match(x, /22 Oct 2025.*24 Oct 2025/, "first and last scan");
    await page.locator("#chartGrid #gridShared").uncheck();
    assert.equal((await page.locator('#chartGrid .g-chart[data-key="lv-g2"] .g-yh').innerText()).trim(), "26 mm", "without the shared axis each chart has its own range (level 2's highest is 26)");
  });
});

test("e2e: hovering a scan in one chart marks the same scan in every chart and shows each chart's value there", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openGridFor(page, base);
    const one = page.locator('#chartGrid .g-chart[data-key="lv-g1"] .g-plot'), two = page.locator('#chartGrid .g-chart[data-key="lv-g2"] .g-plot');
    const box = (await one.boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    assert.match(await one.locator(".g-tip").innerText(), /22 Oct 2025 · mean 11\.5/, "the hovered chart");
    assert.match(await two.locator(".g-tip").innerText(), /22 Oct 2025 · mean 13 \(n=1\)/, "the other chart shows its own value at the same scan");
    assert.equal(await page.locator("#chartGrid .g-cursor").evaluateAll((els) => els.filter((e) => getComputedStyle(e).display !== "none").length), 2, "a marker line in both charts");
    await page.mouse.move(box.x - 40, box.y - 40);
    assert.equal(await page.locator("#chartGrid .g-cursor").evaluateAll((els) => els.filter((e) => getComputedStyle(e).display !== "none").length), 0, "gone when the pointer leaves");
  });
});

test("e2e: overlay lays a row's charts on top of each other (plant lines and means) with a clickable legend; statistics swaps the lines for faint bands; the setting is remembered", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openGridFor(page, base);
    const grid = page.locator("#chartGrid");
    assert.equal(await grid.locator(".g-chart").count(), 2);
    await grid.locator("#gridOverlay").check();
    assert.equal(await grid.locator(".g-row").count(), 1);
    assert.equal(await grid.locator(".g-chart.overlay").count(), 1, "one chart for the row");
    assert.equal(await grid.locator(".g-mean").count(), 0, "no bold mean line unless statistics is on");
    assert.equal(await grid.locator(".g-line").count(), 3, "every plant's line, as in the separate charts");
    assert.equal(await grid.locator(".g-ys").count(), 4, "each series names its own highest and lowest value, so the axis labels are gone");
    assert.equal(await grid.locator(".g-chart.overlay .g-yh").count(), 0);
    assert.equal(await grid.locator("button.g-leg").count(), 2, "a legend entry per level");
    const hi = Math.max(...(await grid.locator('.g-chart.overlay .g-ys[data-kind="max"]').allInnerTexts()).map((t) => Number(t.trim().replace(/ mm$/, ""))));
    assert.ok(hi > 34.5, `the scale now fits the plant lines too, not only the means (${hi})`);

    const plot = grid.locator(".g-chart.overlay .g-plot");
    const box = (await plot.boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    const tip = await plot.locator(".g-tip").innerText();
    assert.match(tip, /22 Oct 2025/);
    assert.match(tip, /GroupID: 1 · mean 11\.5/);
    assert.match(tip, /GroupID: 2 · mean 13/);

    await grid.locator("button.g-leg", { hasText: "GroupID: 2" }).click();
    assert.equal(await grid.locator(".g-line").count(), 2, "clicking a legend entry hides that level's lines");
    await grid.locator("button.g-leg", { hasText: "GroupID: 2" }).click();
    assert.equal(await grid.locator(".g-line").count(), 3, "and shows them again");

    await grid.locator("#gridStats").check();
    assert.equal(await grid.locator(".g-line").count(), 0);
    const opacity = await grid.locator(".g-band").first().evaluate((e) => Number(getComputedStyle(e).opacity));
    assert.ok(opacity > 0 && opacity <= 0.12, `bands are very faint in an overlay (${opacity})`);

    assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("ge.grid") ?? "null")).overlay, true);
    await grid.locator("#gridOverlay").uncheck();
    assert.equal(await grid.locator(".g-chart.overlay").count(), 0);
    assert.equal(await grid.locator(".g-chart").count(), 2, "back to a chart per level");
  });
});

test("e2e: a group + people: one 'Add … to … as <profile>' button per PHIS profile (nothing defaulted), the pick sends that profile; a group with an experiment is an ordinary link", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/profiles", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: "prof-d", type: "profile", label: "Default profile" }, { id: "prof-r", type: "profile", label: "Researcher profile" }]) }));
    let linked: any = null;
    await page.route("**/api/link", (r) => { linked = r.request().postDataJSON(); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, linkedPairs: 1, alreadyLinked: 0 }) }); });
    await page.goto(base + "/#browse");
    await idle(page);
    const set = (s: any[]) => page.evaluate((x) => { selection = new Map(x.map((i: any) => [i.id, i])); renderActionbar(); }, s);
    const grp = { id: "grp-1", type: "group", label: "Researchers" };
    const thomas = { id: "acc-1", type: "account", label: "Thomas Bawin" };
    await set([grp, thomas]);
    await idle(page);
    assert.deepEqual(await page.locator("#actionbar button[data-profile]").allInnerTexts(), ["Add Thomas Bawin to Researchers as Default profile", "Add Thomas Bawin to Researchers as Researcher profile"]);
    assert.equal(await page.locator("#linkSelectionBtn").count(), 0, "no generic Link button that would pick a profile for you");
    await page.locator('#actionbar button[data-profile="prof-r"]').click();
    await idle(page);
    assert.deepEqual(linked, { items: [{ type: "group", id: "grp-1" }, { type: "account", id: "acc-1" }], profile: "prof-r" });

    await set([grp, { id: "exp-1", type: "experiment", label: "Trial" }]);
    assert.equal(await page.locator("#linkSelectionBtn").innerText(), "Link selection", "sharing an experiment with a group is a plain link");
    await set([grp, thomas, { id: "exp-1", type: "experiment", label: "Trial" }]);
    assert.match(await page.locator("#actionbar").innerText(), /Add people to a group on their own/);
  });
});

test("e2e: a profile page has a rights editor: tick boxes per area (see/change/delete), presets, copy from another profile, a caution on access-controlling areas, and Save says who is affected and what changes", async () => {
  await withServerAndBrowser(async (base, page) => {
    const rights = (credentials: string[]) => ({
      id: "prof-1", name: "Researcher profile", credentials, extra: [],
      usedBy: [{ id: "grp-1", label: "Researchers", members: 3 }],
      areas: [
        { key: "accounts", label: "Accounts", controlsAccess: true, rights: [{ id: "account-modification", kind: "modification", label: "Change" }, { id: "account-access", kind: "access", label: "See" }] },
        { key: "devices", label: "Devices", rights: [{ id: "device-modification", kind: "modification", label: "Change" }, { id: "device-delete", kind: "delete", label: "Delete" }, { id: "device-access", kind: "access", label: "See" }] },
      ],
    });
    await page.route("**/api/profiles", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: "prof-1", type: "profile", label: "Researcher profile" }, { id: "prof-2", type: "profile", label: "Viewer" }]) }));
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: "prof-1", actions: ["rename", "delete"], facts: [{ label: "Rights", value: "2" }], relations: [] }) }));
    let saved: any = null;
    await page.route("**/api/profile-rights*", async (r) => {
      const url = new URL(r.request().url());
      if (r.request().method() === "PUT") { saved = r.request().postDataJSON(); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(rights(saved.credentials)) }); }
      const id = url.searchParams.get("profile");
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(id === "prof-2" ? { ...rights(["device-access", "account-access"]), id: "prof-2", name: "Viewer" } : rights(["account-access", "device-access"])) });
    });
    let asked = "";
    page.on("dialog", (d) => { asked = d.message(); return d.accept(); });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openNode({ id: "prof-1", type: "profile", label: "Researcher profile" }));
    const ed = page.locator("#rightsEditor");
    await ed.locator("table.rights-table").waitFor();
    assert.match(await ed.locator(".rights-head").innerText(), /2 of 5 rights/);
    assert.match(await ed.locator(".rights-used").innerText(), /Held by 3 people in Researchers/);
    assert.equal(await ed.locator('input[data-r="account-access"]').isChecked(), true);
    assert.equal(await ed.locator('input[data-r="device-modification"]').isChecked(), false);
    assert.equal(await ed.locator("#rightsSave").isDisabled(), true, "nothing to save yet");
    assert.equal(await ed.locator(".rt-caution.on").count(), 0, "no caution while accounts can only be seen");

    await ed.locator('input[data-r="account-modification"]').check();
    assert.equal(await ed.locator(".rt-caution.on").count(), 1, "changing accounts lights the caution");
    await ed.locator('th.rt-area[data-area="devices"]').click();
    assert.equal(await ed.locator('input[data-r="device-delete"]').isChecked(), true, "a row header ticks the whole area");
    await ed.locator('th.rt-kind[data-kind="delete"]').click();
    assert.equal(await ed.locator('input[data-r="device-delete"]').isChecked(), false, "a column header clears a kind everywhere (all were ticked)");
    await ed.locator('[data-preset="access"]').click();
    assert.equal(await ed.locator('input[data-r="account-modification"]').isChecked(), false);
    assert.equal(await ed.locator('input[data-r="device-access"]').isChecked(), true);
    await ed.locator('[data-preset="all"]').click();
    assert.match(await ed.locator(".rights-head").innerText(), /5 of 5 rights/);
    await ed.locator("#rightsRevert").click();
    assert.match(await ed.locator(".rights-head").innerText(), /2 of 5 rights/, "revert restores the saved rights");

    await ed.locator("#rightsCopy").selectOption("prof-2");
    await idle(page);
    assert.match(await ed.locator(".rights-foot").innerText(), /Not saved yet: 0 added, 0 removed|Saved/, "copying the same rights changes nothing");
    await ed.locator('input[data-r="device-modification"]').check();
    await ed.locator("#rightsSave").click();
    await idle(page);
    assert.match(asked, /This changes what 3 people can do \(Researchers\)/);
    assert.match(asked, /Added: Devices \(change\)/);
    assert.deepEqual([...saved.credentials].sort(), ["account-access", "device-access", "device-modification"]);
    assert.equal(saved.profile, "prof-1");
    assert.equal(await ed.locator("#rightsSave").isDisabled(), true, "saved: the editor is clean again");
  });
});

test("e2e: a provenance (who made the data) or a note can be linked to a person from the selection pane; an experiment still asks for a role", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    const plan = (items: { id: string; type: string; label: string }[]) => page.evaluate((its) => {
      /* eslint-disable no-undef */
      selection = new Map(its.map((i) => [i.id, i]));
      return linkPlan();
      /* eslint-enable no-undef */
    }, items);
    const person = { id: "per-1", type: "person", label: "Anna" };
    assert.deepEqual(await plan([{ id: "pv-1", type: "provenance", label: "Import" }, person]), { kind: "link" });
    assert.deepEqual(await plan([{ id: "n-1", type: "annotation", label: "A note" }, person]), { kind: "link" });
    const forExperiment: any = await plan([{ id: "exp-1", type: "experiment", label: "Trial" }, person]);
    assert.ok(forExperiment.roles?.length, "an experiment still asks which role");
  });
});

test("e2e: sameId tells apart URIs that differ only before a shared last segment (PHIS adds /1 to reused URIs) but still matches full, prefixed and bare forms", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    const r = await page.evaluate(() => ({
      differentPlants: sameId("https://phis.pheno.no/id/scientific-object/so-b1-c1/1", "https://phis.pheno.no/id/scientific-object/so-b1-c2/1"),
      samePlant: sameId("https://phis.pheno.no/id/scientific-object/so-b1-c1/1", "https://phis.pheno.no/id/scientific-object/so-b1-c1/1"),
      fullVsPrefixed: sameId("https://phis.pheno.no/id/scientific-object/so-b1-c1/1", "phis:id/scientific-object/so-b1-c1/1"),
      fullVsBare: sameId("https://phis.pheno.no/id/scientific-object/so-p1", "so-p1"),
      suffixOnly: sameId("https://phis.pheno.no/id/scientific-object/so-b1-c1/1", "1"),
    }));
    assert.equal(r.differentPlants, false, "two plants whose URIs both end in /1 are not the same plant");
    assert.equal(r.samePlant, true);
    assert.equal(r.fullVsPrefixed, true, "full and prefixed forms of one URI match");
    assert.equal(r.fullVsBare, true, "a bare id matches its full URI");
    assert.equal(r.suffixOnly, false, "a bare '1' is not every URI ending in /1");
  });
});

test("e2e: layout — the blocked-delete banner, a long title and a long chip stay inside the detail pane at narrow widths", async () => {
  await withServerAndBrowser(async (base, page) => {
    const longTitle = "Imported from a TraitFinder export by the Graph Explorer on 2026-10-08 with a very long provenance name";
    await page.route("**/api/node-detail*", (r) => {
      const u = new URL(r.request().url());
      const json = (body: unknown) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
      if (u.searchParams.get("type") !== "experiment") return json({ uri: "x", actions: [], relations: [] });
      return json({ uri: u.searchParams.get("id"), actions: ["rename", "delete", "link"], relations: [
        { label: "Scientific objects", field: "scientific_object", blocksDelete: true, items: [{ id: "so-1", type: "scientific_object", label: "Plant" }] },
        { label: "Annotations", items: [{ id: "n-1", type: "annotation", label: longTitle }] },
      ] });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Experiments");
    await page.locator("#rowlist .row .row-nav").first().click();
    await idle(page);
    await page.locator("#deleteNodeBtn").click();
    await idle(page);
    for (const width of [360, 520, 900]) {
      await page.setViewportSize({ width, height: 800 });
      await idle(page);
      const r = await page.evaluate(() => {
        const body = document.getElementById("detailBody")!.getBoundingClientRect();
        const text = document.querySelector(".del-card-body")!.getBoundingClientRect();
        const wide = [...document.querySelectorAll<HTMLElement>("#detailBody *")]
          .filter((el) => el.getBoundingClientRect().right > body.right + 1 && getComputedStyle(el).position !== "fixed")
          .map((el) => el.tagName + "." + el.className);
        return { textWidth: text.width, wide, pageScroll: document.documentElement.scrollWidth - window.innerWidth };
      });
      assert.ok(r.textWidth >= 150, `${width}px: banner text is only ${r.textWidth}px wide`);
      assert.deepEqual(r.wide, [], `${width}px: elements overflow the detail pane`);
      // (the masthead subtitle overflows below ~400px: known, outside this panel check)
      if (width >= 520) assert.ok(r.pageScroll <= 1, `${width}px: page scrolls sideways by ${r.pageScroll}px`);
    }
  });
});

test("e2e: a big selection stays short — list scrolls inside the pane, groups by type and folds, Clear lives in the header", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => {
      for (let i = 0; i < 30; i++) selection.set("so-" + i, { id: "so-" + i, type: "scientific_object", label: "Plant " + i });
      for (let i = 0; i < 3; i++) selection.set("v-" + i, { id: "v-" + i, type: "variable", label: "Var " + i });
      hxAfterPick();
    });
    assert.equal(await page.locator("#selList .sel-group").count(), 2);
    assert.equal(await page.locator("#selList .sel-item").count(), 3, "30 plants folded; the 3 variables show");
    assert.ok((await page.locator("#selList").evaluate((e) => e.getBoundingClientRect().height)) <= 245);
    await page.locator(".sel-group-toggle", { hasText: "30" }).click();
    assert.equal(await page.locator("#selList .sel-item").count(), 33);
    assert.ok((await page.locator("#selList").evaluate((e) => e.getBoundingClientRect().height)) <= 245, "unfolded list scrolls inside the pane");
    const clear = page.locator("#selClear");
    assert.ok(await clear.isVisible());
    assert.equal(await page.locator("#actionbar #clearSel").count(), 0, "no second Clear in the action bar");
    await clear.click();
    assert.equal(await page.locator("#selList .sel-item").count(), 0);
    assert.ok(await clear.isHidden());
  });
});

test("e2e: import review — the pencil on a row edits it in place, Save re-plans with the edit (X-Import-Edits), the run carries it too, a refusal shows in place, Undo all clears it", async () => {
  await withServerAndBrowser(async (base, page) => {
    const FILE_NAME = "UiT trial", seen: (string | undefined)[] = [];
    let runEdits: string | undefined;
    const planFor = (edits: any) => ({
      instrument: "TraitFinder (HortControl export)",
      experiment: { name: edits.experiment?.name ?? FILE_NAME, startDate: "2025-11-25", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [],
      factors: [{ name: "Treatment", levels: ["15C", "18C"] }], vocabulary: [],
      variables: { existing: ["NDVI"], missing: ["Height"], parts: [] },
      objects: { count: 2, kinds: [{ type: "plant", count: 2 }], sample: [] },
      original: { experiment: { name: FILE_NAME, startDate: "2025-11-25" }, germplasm: ["Olve"], factors: [{ name: "Treatment", levels: ["15C", "18C"] }], variables: ["NDVI", "Height"] },
      edits, warnings: [],
    });
    await page.route("**/api/import/plan", (route) => {
      const header = route.request().headers()["x-import-edits"];
      seen.push(header);
      const edits = header ? JSON.parse(decodeURIComponent(header)) : {};
      if (edits.experiment?.name === "BAD") return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "The experiment name can't be empty." }) });
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(planFor(edits)) });
    });
    await page.route("**/api/import/run**", (route) => {
      runEdits = route.request().headers()["x-import-edits"];
      return route.fulfill({ status: 200, contentType: "application/x-ndjson", body: JSON.stringify({ result: { experiment: { id: "e", type: "experiment", label: "x" }, created: { germplasm: 0, factors: 0, objects: 2 } } }) + "\n" });
    });
    await page.goto(base);
    await idle(page);
    await page.locator("#importBtn").click();
    await page.locator("#importFile").setInputFiles({ name: "export.zip", mimeType: "application/zip", buffer: Buffer.from("PK") });
    await page.locator("#importRunBtn").waitFor();
    assert.deepEqual(seen, [undefined], "the first plan has no edits");
    // The variables row offers an edit (a new variable), and so do the others.
    assert.deepEqual(await page.locator(".import-edit").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.edit)), ["experiment", "germplasm", "factors", "objectLinks", "variables"]);

    // A refusal from the server is shown in the editor and nothing changes.
    await page.locator('.import-edit[data-edit="experiment"]').click();
    await page.locator('input[data-k="name"]').fill("BAD");
    await page.locator('[data-act="save"]').click();
    await page.locator(".import-editor .import-warning:not([hidden])").waitFor();
    assert.match(await page.locator(".import-editor .import-warning").innerText(), /name can't be empty/);
    assert.match(await page.locator("#importPlan").innerText(), /Experiment/);

    // A good edit: re-planned with the header, shown as edited, and the run carries it.
    await page.locator('input[data-k="name"]').fill("  My trial ");
    await page.locator('[data-act="save"]').click();
    await page.locator(".import-edited").waitFor();
    assert.deepEqual(JSON.parse(decodeURIComponent(seen.at(-1)!)), { experiment: { name: "My trial" } }, "only what changed, trimmed, keyed by the file's own names");
    assert.match((await page.locator(".import-section").first().innerText()).replace(/\s+/g, " "), /New: My trial, starting 2025-11-25/);
    assert.equal(await page.locator("#importEditor, .import-editor").count(), 0, "the editor closed");
    await page.locator("#importRunBtn").click();
    await page.locator("#importOpenBtn").waitFor();
    assert.deepEqual(JSON.parse(decodeURIComponent(runEdits!)), { experiment: { name: "My trial" } });
  });
});

test("e2e: import review — factor levels and new variables are editable by the file's names, reused variables are not offered, Undo all changes goes back to the file's names", async () => {
  await withServerAndBrowser(async (base, page) => {
    const seen: (string | undefined)[] = [];
    await page.route("**/api/import/plan", (route) => {
      const header = route.request().headers()["x-import-edits"];
      seen.push(header);
      const edits = header ? JSON.parse(decodeURIComponent(header)) : {};
      const level = (l: string) => edits.factors?.Treatment?.levels?.[l] ?? l;
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
        instrument: "TraitFinder (HortControl export)", experiment: { name: "T", startDate: "2025-11-25", exists: false },
        germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [],
        factors: [{ name: "Treatment", levels: [level("15C"), "18C"] }], vocabulary: [],
        variables: { existing: ["NDVI"], missing: ["Height"], parts: [] }, objects: { count: 1, kinds: [], sample: [] },
        original: { experiment: { name: "T", startDate: "2025-11-25" }, germplasm: [], factors: [{ name: "Treatment", levels: ["15C", "18C"] }], variables: ["NDVI", "Height"] },
        edits, warnings: [],
      }) });
    });
    await page.goto(base);
    await idle(page);
    await page.locator("#importBtn").click();
    await page.locator("#importFile").setInputFiles({ name: "export.zip", mimeType: "application/zip", buffer: Buffer.from("PK") });
    await page.locator("#importRunBtn").waitFor();
    assert.equal(await page.locator('.import-edit[data-edit="germplasm"]').count(), 0, "no germplasm in the file, nothing to edit");
    await tab(page, "variables");
    await page.locator('.import-edit[data-edit="variables"]').click();
    assert.deepEqual(await page.locator('.import-editor input[data-orig]').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).dataset.orig)), ["Height"], "only the new variable");
    await page.locator('.import-editor [data-act="cancel"]').click();
    await tab(page, "factors");
    await page.locator('.import-edit[data-edit="factors"]').click();
    await page.locator('input[data-factor="Treatment"][data-level="15C"]').fill("15 °C");
    await page.locator('.import-editor [data-act="save"]').click();
    await page.locator(".import-edited").waitFor();
    assert.deepEqual(JSON.parse(decodeURIComponent(seen.at(-1)!)), { factors: { Treatment: { levels: { "15C": "15 °C" } } } });
    assert.match((await page.locator("#importPlan").innerText()).replace(/\s+/g, " "), /Treatment: 2 levels \(15 °C, 18C\)/);
    await page.locator("#importUndoEdits").click();
    await page.locator(".import-edited").waitFor({ state: "detached" });
    assert.equal(seen.at(-1), undefined, "no edits are sent after Undo all changes");
    assert.match((await page.locator("#importPlan").innerText()).replace(/\s+/g, " "), /Treatment: 2 levels \(15C, 18C\)/);
  });
});

test("e2e: navbar switches views and the hash follows", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base);
    assert.deepEqual(await page.locator("#mainnav a").allTextContents(), ["Overview", "Import", "Set up", "Browse"]);
    assert.equal(await page.evaluate(() => document.body.dataset.view), "overview");

    await page.locator("#mainnav a", { hasText: "Browse" }).click();
    await page.waitForFunction(() => document.body.dataset.view === "browse");
    assert.equal(await page.evaluate(() => location.hash), "#browse");
    assert.equal(await page.locator("#explorerPane").isVisible(), true);

    await page.goBack();
    await page.waitForFunction(() => document.body.dataset.view === "overview");
    assert.equal(await page.locator("#explorerPane").isVisible(), false);

    await page.goto(base + "/#nope");
    assert.equal(await page.evaluate(() => document.body.dataset.view), "overview");
  });
});

const TWO_TRIALS = [
  { id: "phis:id/experiment/e1", type: "experiment", label: "Barley 2024" },
  { id: "phis:id/experiment/e2", type: "experiment", label: "Bean 2025" },
];

test("e2e: overview shows the import card and the trials; the arrow opens one in Browse", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/experiments", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(TWO_TRIALS) }));
    await page.goto(base);
    assert.equal(await page.locator("#importBtn").textContent(), "Import from an instrument…");
    await page.locator("#pageBody .row[data-id]").first().waitFor();
    assert.deepEqual(await page.locator("#pageBody .row .row-label").allTextContents(), ["Barley 2024", "Bean 2025"]);

    // the pages are outside the selection system: no selection pane, and a click goes to that trial in Browse
    assert.equal(await page.locator("#selectionPane").isVisible(), false);
    await page.locator("#pageBody .row", { hasText: "Barley 2024" }).click();
    await page.waitForFunction(() => document.body.dataset.view === "browse");
    assert.match(await page.locator(".crumbs").textContent() ?? "", /Barley 2024/);
    assert.equal(await page.locator("#selectionPane").isVisible(), false, "no window while nothing is selected");
  });
});

test("e2e: overview with no trials, or a failing list, still shows search and the import card", async () => {
  for (const reply of [{ status: 200, body: "[]" }, { status: 404, body: "{\"error\":\"down\"}" }]) {
    await withServerAndBrowser(async (base, page) => {
      await page.route("**/api/experiments", (r) => r.fulfill({ status: reply.status, contentType: "application/json", body: reply.body }));
      await page.goto(base);
      await page.locator("#importBtn").waitFor();
      assert.equal(await page.locator("#searchInput").isVisible(), true);
      assert.match(await page.locator("#pageBody .empty-hint").textContent() ?? "", /No trials/);
    });
  }
});

test("e2e: the import page is the import itself: a drop area with the past imports under it, no pop-up", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/imports*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([
      { batch: "b-2", issued: "2026-12-02T10:00:00Z", count: 5, provenance: { uri: "prov-1", id: "prov-1", name: "PlantEye_Parameters" }, experiment: { uri: "e-2", id: "e-2", name: "Trial 2" } },
      { batch: "b-1", issued: "2026-12-01T10:00:00Z", count: 1, provenance: { uri: "prov-1", id: "prov-1", name: "PlantEye_Parameters" }, experiment: { uri: "e-1", id: "e-1", name: "Trial 1" } },
    ]) }));
    await page.goto(base + "/#import");
    await page.locator("#pastImports .row[data-id]").first().waitFor();
    assert.equal(await page.locator("#importPick").isVisible(), true, "one visible button; the file inputs are behind it");
    assert.deepEqual(await page.locator("#pastImports .row .row-label").allTextContents(), ["Trial 2", "Trial 1"], "the experiment each import wrote to, newest first");
    const first = (await page.locator("#pastImports .past-import").first().getAttribute("title")) ?? "";
    assert.match(first, /2026-12-02 10:00/);
    assert.match(first, /5 measured values/);
    assert.match(first, /PlantEye_Parameters/);
    assert.match((await page.locator("#pastImports .past-import").nth(1).getAttribute("title")) ?? "", /1 measured value\b/, "singular for one");
    assert.equal(await page.locator("#pastImports button:has-text('Undo')").count(), 0, "read-only: undoing is offered only right after an import");
    assert.equal(await page.locator("#importOverlay.open").count(), 0);
  });
});

test("e2e: past imports show the newest five and fold the rest behind one button", async () => {
  await withServerAndBrowser(async (base, page) => {
    const many = Array.from({ length: 7 }, (_, n) => ({ batch: "b-" + n, issued: "2026-12-0" + (7 - n) + "T10:00:00Z", count: 10 + n, provenance: { uri: "p", id: "p", name: "PlantEye_Parameters" }, experiment: { uri: "e-1", id: "e-1", name: "Trial 1" } }));
    await page.route("**/api/imports*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(many) }));
    await page.goto(base + "/#import");
    await page.locator("#pastMore").waitFor();
    assert.equal(await page.locator("#pastImports .past-import:visible").count(), 5);
    assert.match(await page.locator("#pastMore").innerText(), /Show all 7/);
    await page.locator("#pastMore").click();
    assert.equal(await page.locator("#pastImports .past-import:visible").count(), 7);
    assert.equal(await page.locator("#pastMore").count(), 0, "the button goes once it has done its job");
  });
});

test("e2e: right after an import its measured values can be undone, once, with the count in the confirm; the Past imports list has no undo", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const plan = { instrument: "TraitFinder (PlantEye)", experiment: { name: "Barley 2024", startDate: "2025-10-22", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [{ name: "Replicate", levels: ["1"] }], vocabulary: [],
      variables: { existing: [], missing: ["NDVI Average"], parts: [] }, objects: { count: 3, kinds: [{ type: "plant", count: 3 }], sample: [] }, warnings: [] };
    await page.route("**/api/import/plan", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(plan) }));
    const undo = { provenance: "prov-full", experiment: "e-full", batches: [{ batch: "b-1", count: 4 }, { batch: "b-2", count: 3 }] };
    await page.route("**/api/import/run**", (r) => r.fulfill({ status: 200, contentType: "application/x-ndjson", body: JSON.stringify({ result: { experiment: { id: "phis:id/experiment/e1", type: "experiment", label: "Barley 2024" }, created: { objects: 3, factors: 0, germplasm: 0, values: 7 }, undo } }) + "\n" }));
    const deletes: string[] = [];
    await page.route("**/api/provenance-values*", (r) => { deletes.push(r.request().method() + " " + decodeURIComponent(new URL(r.request().url()).search)); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ deleted: deletes.length === 1 ? 4 : 3 }) }); });
    await page.route("**/api/imports*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([
      { batch: "b-1", issued: "2026-12-01T10:00:00Z", count: 4, provenance: { uri: "prov-full", id: "prov-1", name: "PlantEye_Parameters" }, experiment: { uri: "e-full", id: "e-1", name: "Trial 1" } }]) }));
    await page.goto(base + "/#import");
    assert.equal(await page.locator("#pastImports [data-undo], #pastImports button:has-text('Undo')").count(), 0, "the list only informs");
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await page.locator("#importRunBtn").click();
    await page.locator("#importUndoBtn").waitFor();
    const dlg = page.locator("dialog.create-dialog");
    await page.locator("#importUndoBtn").click();
    await dlg.waitFor();
    const text = await dlg.innerText();
    assert.match(text, /Undo this import\?/);
    assert.match(text, /Deletes the 7 measured values it wrote in Barley 2024./);
    assert.match(text, /objects, factors and notes it created stay/);
    await dlg.getByRole("button", { name: "Cancel" }).click();
    await dlg.waitFor({ state: "detached" });
    assert.deepEqual(deletes, [], "declining deletes nothing");
    await page.locator("#importUndoBtn").click();
    await dlg.getByRole("button", { name: "Delete values" }).click();
    await page.locator("#importUndoBtn").waitFor({ state: "detached" });
    const concluded = await page.locator("#importFooter .import-undone").innerText();
    assert.match(concluded, /Import undone/);
    assert.match(concluded, /Deleted 7 measured values from Barley 2024/);
    assert.match(concluded, /Still in PHIS: 3 scientific objects/);
    assert.deepEqual(deletes, ["DELETE ?id=prov-full&experiment=e-full&batch=b-1&expected=4", "DELETE ?id=prov-full&experiment=e-full&batch=b-2&expected=3"], "each batch, with the count that was confirmed");
  });
});

test("e2e: Stop import during a run tells the server, says it is stopping, then the finished screen says it stopped and still offers Undo for the values already written", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const plan = { instrument: "TraitFinder (PlantEye)", experiment: { name: "Barley 2024", startDate: "2025-10-22", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: [], missing: [], parts: [] }, objects: { count: 3, kinds: [{ type: "plant", count: 3 }], sample: [] }, warnings: [] };
    await page.route("**/api/import/plan", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(plan) }));
    let cancelled = "";
    let release: () => void = () => {};
    const stopped = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/import/cancel*", (r) => { cancelled = new URL(r.request().url()).searchParams.get("runId") ?? ""; release(); return r.fulfill({ status: 200, contentType: "application/json", body: "{}" }); });
    let ran = "";
    await page.route("**/api/import/run**", async (r) => {
      ran = new URL(r.request().url()).searchParams.get("runId") ?? "";
      await stopped;
      await r.fulfill({ status: 200, contentType: "application/x-ndjson", body: JSON.stringify({ result: { stopped: true, experiment: { id: "phis:id/experiment/e1", type: "experiment", label: "Barley 2024" }, created: { objects: 3, factors: 0, germplasm: 0, values: 4 }, undo: { provenance: "p", experiment: "e", batches: [{ batch: "b", count: 4 }] } } }) + "\n" });
    });
    await page.goto(base + "/#import");
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await page.locator("#importRunBtn").click();
    await page.locator("#importStop").click();
    await page.locator("#importUndoBtn").waitFor();
    assert.ok(ran && cancelled === ran, "the same run id is sent to the run and to Stop");
    assert.match(await page.locator("#importFooter").innerText(), /^Stopped\./);
    assert.match(await page.locator("#importFooter").innerText(), /Nothing after that was written/);
  });
});

test("e2e: the review's Measurements tab opens a window with the values a page at a time; filter, chips and column choice ask the server again; Close leaves the review as it was", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const plan = { instrument: "TraitFinder (PlantEye)", experiment: { name: "Barley 2024", startDate: "2025-10-22", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: [], missing: [], parts: [] }, objects: { count: 1, kinds: [{ type: "plant", count: 1 }], sample: [] }, warnings: [],
      measurements: { count: 4, objects: 1, variables: 3, days: 1, first: "2025-11-25T08:42:00", last: "2025-11-25T08:42:00", skipped: { empty: 1, notNumbers: { count: 0, examples: [] }, contradictions: { count: 0, examples: [] } }, timezone: "UTC" } };
    await page.route("**/api/import/plan", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(plan) }));
    const asked: string[] = [];
    await page.route("**/api/import/inspect*", (r) => {
      const u = new URL(r.request().url()).searchParams;
      asked.push([u.get("kind"), u.get("flag"), u.get("q")].join("|"));
      const left = u.get("flag") === "leftout";
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(left
        ? { kind: "leftout", counts: { values: 4, leftOut: 1, outliers: 1 }, days: [], total: 1, page: 0, rows: [{ object: "B1-C1", variable: "Hue", date: "2025-11-25T08:42:00", reason: "empty", text: "" }] }
        : { kind: "measurements", counts: { values: 4, leftOut: 1, outliers: 1 }, days: [], columns: ["Height", "NDVI", "Hue"], total: 2, page: 0, rows: [
          { object: "B1-C1", date: "2025-11-25T08:42:00", sensor: "", cells: { Height: 10, NDVI: 0.5, Hue: 71 }, flags: [] },
          { object: "B1-C2", date: "2025-11-25T08:42:00", sensor: "", cells: { Height: 950, NDVI: 0.4, Hue: 70 }, flags: ["Height"] }] }) });
    });
    await page.goto(base + "/#import");
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await page.locator("#importRunBtn").waitFor();
    await page.locator('.import-tab[data-tab="measurements"]').click();
    await page.locator('.import-section[data-section="measurements"] .import-inspect').click();
    const win = page.locator("dialog.inspect-window");
    await win.locator("table").waitFor();
    assert.deepEqual(await win.locator("th").allInnerTexts(), ["Object", "Scan time", "Height", "NDVI", "Hue"]);
    assert.equal(await win.locator("td.out").innerText(), "950", "a value far from the rest is marked");
    assert.match(await win.locator("#inspCount").innerText(), /Showing 2 of 2/);
    await win.locator("#inspChips [data-flag=leftout]").click();
    await win.locator("th", { hasText: "Why it is left out" }).waitFor();
    assert.match(await win.locator("td").nth(3).innerText(), /empty/);
    await win.locator("#inspChips [data-flag=all]").click();
    await win.locator("#inspQ").fill("C2");
    await win.locator("th", { hasText: "NDVI" }).waitFor();
    await page.waitForFunction(() => document.querySelector("#inspQ") && true);
    await idle(page);
    assert.ok(asked.some((x) => x === "measurements||C2"), "the filter goes to the server: " + asked.join(" "));
    // the columns are a list chosen with the selection rules
    await win.locator(".inspect-cols summary").click();
    assert.match(await win.locator(".inspect-cols summary").innerText(), /Columns \(3 of 3\)/);
    await win.locator(".cols-row", { hasText: "NDVI" }).click();
    assert.deepEqual(await win.locator("th").allInnerTexts(), ["Object", "Scan time", "NDVI"], "a click chooses one column");
    await win.locator(".cols-row", { hasText: "Hue" }).click({ modifiers: ["Control"] });
    assert.deepEqual(await win.locator("th").allInnerTexts(), ["Object", "Scan time", "NDVI", "Hue"], "Ctrl+click adds one");
    await win.locator(".cols-row", { hasText: "Height" }).click({ modifiers: ["Shift"] });
    assert.deepEqual(await win.locator("th").allInnerTexts(), ["Object", "Scan time", "Height", "NDVI", "Hue"], "Shift+click chooses the range from the last click");
    await win.locator("[data-cols=none]").click();
    assert.deepEqual(await win.locator("th").allInnerTexts(), ["Object", "Scan time"], "Clear takes every column off");
    await win.locator("[data-cols=all]").click();
    assert.match(await win.locator(".inspect-cols summary").innerText(), /Columns \(3 of 3\)/);
    await win.locator("#inspClose").click();
    await win.waitFor({ state: "detached" });
    assert.equal(await page.locator("#importRunBtn").isVisible(), true, "the review is as it was");
  });
});

test("e2e: the inspect window is one long list: the next chunk loads while you scroll, and the count says how many are in", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const plan = { instrument: "TraitFinder (PlantEye)", experiment: { name: "Barley 2024", startDate: "2025-10-22", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: [], missing: [], parts: [] }, objects: { count: 450, kinds: [{ type: "plant", count: 450 }], sample: [] }, warnings: [] };
    await page.route("**/api/import/plan", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(plan) }));
    const pages: string[] = [];
    await page.route("**/api/import/inspect*", (r) => {
      const n = Number(new URL(r.request().url()).searchParams.get("page"));
      pages.push(String(n));
      const rows = Array.from({ length: Math.max(0, Math.min(200, 450 - n * 200)) }, (_, i) => ({ name: "P" + (n * 200 + i), type: "plant", parent: "", germplasm: "", factors: "", place: "", status: "new" }));
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ kind: "objects", total: 450, page: n, size: 200, rows }) });
    });
    await page.goto(base + "/#import");
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await page.locator("#importRunBtn").waitFor();
    await page.locator('.import-tab[data-tab="objects"]').click();
    await page.locator('.import-section[data-section="objects"] .import-inspect').click();
    const win = page.locator("dialog.inspect-window");
    await win.locator("tbody tr").first().waitFor();
    assert.equal(await win.locator("#inspPrev, #inspNext").count(), 0, "no page buttons");
    await page.waitForFunction(() => { const el = document.querySelector("#inspBody"); el.scrollTop = el.scrollHeight; return el.querySelectorAll("tbody tr").length === 450; }, null, { timeout: 15000 }); // keeps scrolling to the end, as a reader would
    assert.match(await win.locator("#inspCount").innerText(), /Showing 450 of 450$/);
    assert.deepEqual([...new Set(pages)].sort(), ["0", "1", "2"]);
  });
});

test("e2e: opening a past import and coming back (Back) gives the import review again, with the same file", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const plan = { instrument: "TraitFinder (PlantEye)", experiment: { name: "Barley 2024", startDate: "2025-10-22", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: [], missing: [], parts: [] }, objects: { count: 1, kinds: [{ type: "plant", count: 1 }], sample: [] }, warnings: [] };
    await page.route("**/api/import/plan", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(plan) }));
    await page.goto(base + "/#import");
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await page.locator("#importRunBtn").waitFor();
    await page.evaluate(() => { location.hash = "overview"; });
    await page.waitForFunction(() => document.body.dataset.view === "overview");
    await page.goBack();
    await page.locator("#importRunBtn").waitFor();
    assert.match(await page.locator("#importPlan").innerText(), /Barley 2024/);
  });
});

test("e2e: the device list under Measured with closes without picking anything: Escape, a click elsewhere", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const plan = { instrument: "TraitFinder (PlantEye)", experiment: { name: "Barley 2024", startDate: "2025-10-22", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: [], missing: [], parts: [] }, objects: { count: 1, kinds: [{ type: "plant", count: 1 }], sample: [] }, warnings: [],
      options: { devices: [{ id: "d1", label: "UiT-TraitFinder" }, { id: "d2", label: "Nikon Z6III" }], persons: [], groups: [] } };
    await page.route("**/api/import/plan", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(plan) }));
    await page.goto(base + "/#import");
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await tab(page, "choices");
    const menu = page.locator("#importDeviceMenu");
    await page.locator("#importDeviceAdd").click();
    await menu.waitFor();
    assert.equal(await menu.locator("button").count(), 2);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    await page.locator("#importDeviceAdd").click();
    await menu.waitFor();
    await page.locator("h3", { hasText: "Made by" }).click();
    await menu.waitFor({ state: "hidden" });
    assert.equal(await page.locator("#importDevice .import-chip").count(), 0, "nothing was picked");
    await page.locator("#importDeviceAdd").click();
    await menu.locator("button", { hasText: "Nikon" }).click();
    assert.equal(await page.locator("#importDevice .import-chip").count(), 1);
  });
});

test("e2e: the review's editors search PHIS: experiments, germplasm; the factor editor groups each factor with its levels", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const plan = { instrument: "TraitFinder (PlantEye)", experiment: { name: "Barley 24", startDate: "2025-10-22", exists: false },
      germplasm: { existing: [], missing: ["Bean"], ambiguous: [], codes: [] }, speciesOptions: [], factors: [{ name: "Treatment", exists: false, levels: ["15C", "18C"] }], vocabulary: [],
      variables: { existing: [], missing: [], parts: [] }, objects: { count: 1, kinds: [{ type: "plant", count: 1 }], sample: [] }, warnings: [],
      original: { experiment: { name: "Barley 24", startDate: "2025-10-22" }, germplasm: ["Bean"], codes: {}, factors: [{ name: "Treatment", levels: ["15C", "18C"] }], variables: [] }, edits: {} };
    await page.route("**/api/import/plan", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(plan) }));
    await page.route("**/api/import/experiments", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ name: "Barley 2024", type: "" }, { name: "Wheat 2023", type: "" }]) }));
    await page.route("**/api/import/germplasm", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ name: "Pinto bean", type: "Variety" }, { name: "Oat", type: "Species" }]) }));
    await page.route("**/api/import/factors", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
    await page.route("**/api/import/units", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
    await page.goto(base + "/#import");
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await page.locator("#importRunBtn").waitFor();
    await tab(page, "experiment");
    await page.locator('.import-edit[data-edit="experiment"]').click();
    const name = page.locator('input[data-k="name"]');
    await name.fill("barley");
    await page.locator('.import-suggest div[data-name="Barley 2024"]').click();
    assert.equal(await name.inputValue(), "Barley 2024");
    assert.match(await page.locator(".import-hint").innerText(), /Already in PHIS: the import fills in what it lacks/);
    await name.fill("Something else");
    assert.match(await page.locator(".import-hint").innerText(), /Not in PHIS: a new experiment/);
    await page.locator('[data-act="cancel"]').click();
    await tab(page, "germplasm");
    await page.locator('.import-edit[data-edit="germplasm"]').click();
    await page.locator('input[data-orig="Bean"]').fill("bean");
    await page.locator('.import-suggest div[data-name="Pinto bean"]').click();
    assert.match(await page.locator(".import-hint").innerText(), /Already in PHIS: it is reused/);
    await page.locator('[data-act="cancel"]').click();
    await tab(page, "factors");
    await page.locator('.import-edit[data-edit="factors"]').click();
    assert.match(await page.locator(".import-sub").innerText(), /Treatment/);
    assert.deepEqual(await page.locator("label.import-level").allInnerTexts(), ["15C", "18C"], "the levels are listed under their factor, by the file's own names");
  });
});

test("e2e: a photo in the raw files window opens full screen; the arrows go to the next photo; Close leaves the list as it was", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const plan = { instrument: "Boxeed", experiment: { name: "Seeds", startDate: "2025-10-22", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: [], missing: [], parts: [] }, objects: { count: 2, kinds: [{ type: "plant", count: 2 }], sample: [] }, warnings: [],
      rawFiles: { count: 2, photos: true } };
    await page.route("**/api/import/plan", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(plan) }));
    await page.route("**/api/import/inspect*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ kind: "rawfiles", total: 2, page: 0, size: 200, rows: [
      { kind: "photo", filename: "a.jpg", path: "a.jpg", object: "S1", status: "new", size: 2048 }, { kind: "photo", filename: "b.jpg", path: "b.jpg", object: "S2", status: "new", size: 2048 }] }) }));
    await page.goto(base + "/#import");
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await page.locator("#importRunBtn").waitFor();
    await tab(page, "raw");
    await page.locator('.import-section[data-section="raw"] .import-inspect').click();
    const win = page.locator("dialog.inspect-window");
    await win.locator("figure.zoomable").first().click();
    const box = win.locator(".photo-fs");
    await box.waitFor();
    assert.match(await box.locator(".photo-cap").innerText(), /a\.jpg/);
    await box.locator(".photo-nav.next").click();
    assert.match(await box.locator(".photo-cap").innerText(), /b\.jpg/);
    assert.equal(await box.locator(".photo-nav.next").isHidden(), true, "no next after the last photo");
    await box.locator(".photo-close").click();
    await box.waitFor({ state: "detached" });
    assert.equal(await win.locator("figure").count(), 2);
  });
});

test("e2e: Match to existing... pairs a file object with one already in PHIS: search both, pick, Save asks for a new plan with objectLinks; the match shows and can be taken back", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const seen: (string | undefined)[] = [];
    const planFor = (edits: any) => ({ instrument: "TraitFinder (PlantEye)", experiment: { name: "Barley 24", startDate: "2025-10-22", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: [], missing: [], parts: [] }, warnings: [],
      objects: { count: edits.objectLinks ? 1 : 2, kinds: [{ type: "plant", count: 2 }], sample: [], links: edits.objectLinks ? [{ name: "P1", uri: "so:mine", label: "My plant 7", type: "Plant" }] : [] },
      original: { experiment: { name: "Barley 24", startDate: "2025-10-22" }, germplasm: [], codes: {}, factors: [], variables: [] }, edits, inspectToken: "tok" });
    await page.route("**/api/import/plan", (r) => { const h = r.request().headers()["x-import-edits"]; seen.push(h); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(planFor(h ? JSON.parse(decodeURIComponent(h)) : {})) }); });
    await page.route("**/api/import/inspect*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ kind: "objects", total: 2, page: 0, size: 200, token: "tok", rows: [
      { name: "P1", type: "plant", parent: "", germplasm: "", factors: "", place: "", status: "new" }, { name: "P2", type: "plant", parent: "", germplasm: "", factors: "", place: "", status: "new" }] }) }));
    await page.route("**/api/import/objects*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: "so:mine", name: "My plant 7", type: "Plant" }]) }));
    await page.goto(base + "/#import");
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await page.locator("#importRunBtn").waitFor();
    await tab(page, "objects");
    await page.locator('.import-edit[data-edit="objectLinks"]').click();
    await page.locator(".obj-row").first().waitFor();
    assert.equal(await page.locator(".obj-row").count(), 2);
    await page.locator('input[data-objsearch]').first().fill("plant 7");
    await page.locator('.import-suggest div[data-id="so:mine"]').click();
    assert.match(await page.locator(".obj-count").innerText(), /1 matched/);
    await page.locator('[data-act="save"]').click();
    await page.locator(".import-edited").waitFor();
    assert.deepEqual(JSON.parse(decodeURIComponent(seen.at(-1)!)), { objectLinks: { P1: "so:mine" } });
    assert.match(await page.locator('[data-section="objects"]').innerText(), /Matched by you to objects already in PHIS: 1\s*\(P1 \u2192 My plant 7\)/);
    await page.locator('.import-edit[data-edit="objectLinks"]').click();
    await page.locator(".obj-row .import-chip button").click();
    await page.locator('[data-act="save"]').click();
    await page.waitForFunction(() => !/Matched by you/.test(document.querySelector('[data-section="objects"]')!.textContent!));
  });
});

test("e2e: the Overview import card opens the Import page (not a pop-up)", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base);
    await page.locator("#importBtn").click();
    await page.waitForFunction(() => document.body.dataset.view === "import");
    assert.equal(await page.locator("#importPick").isVisible(), true, "one visible button; the file inputs are behind it");
    assert.equal(await page.locator("#importOverlay.open").count(), 0);
  });
});

test("e2e: a provenance lists its values per experiment, and deleting asks first with the count", async () => {
  await withServerAndBrowser(async (base, page) => {
    const json = (r: import("playwright").Route, body: unknown) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const deletes: string[] = [], asked: string[] = [];
    let accept = false;
    await page.route("**/api/provenances", (r) => json(r, [{ id: "prov-1", type: "provenance", label: "PlantEye_Parameters" }]));
    await page.route("**/api/node-detail*", (r) => json(r, { uri: "prov-1", actions: ["rename", "delete", "link"], relations: [] }));
    await page.route("**/api/provenance-values*", (r) => {
      if (r.request().method() === "DELETE") { deletes.push(new URL(r.request().url()).search); return json(r, { deleted: 10 }); }
      return json(r, { total: 15, experiments: [
        { experiment: "e-1", name: "Trial 1", count: 10, imports: [{ batch: "b-1", issued: "2026-12-01T10:00:00Z", count: 4 }] },
        { experiment: "e-2", name: "Trial 2", count: 5, imports: [] },
      ] });
    });
    page.on("dialog", (d) => { asked.push(d.message()); accept ? d.accept() : d.dismiss(); });
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Data");
    await openRow(page, "Provenances");
    await openRow(page, "PlantEye_Parameters");
    const box = page.locator("#provValues");
    assert.equal(await box.locator(".rel-label").textContent(), "Values");
    assert.deepEqual(await box.locator(".pv-row span").allTextContents(), ["Trial 1 10 measured values", "Trial 2 5 measured values"]);
    assert.deepEqual(await box.locator(".pv-row button").allTextContents(), ["Delete these values", "Delete these values"]);

    const whole = box.getByRole("button", { name: "Delete these values" }).first();
    await whole.click();
    await idle(page);
    assert.match(asked[0], /Delete 10 measured values .*Trial 1\?.*Measured values are research data: they can't be recovered\./);
    assert.deepEqual(deletes, [], "dismissed: nothing sent");
    accept = true;
    await whole.click();
    await idle(page);
    assert.deepEqual(deletes, ["?id=prov-1&experiment=e-1&expected=10"]);
  });
});

test("e2e: the import page has one Or choose button; its menu offers files or a folder, each opening the browser picker; Escape closes it", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/provenances", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
    await page.goto(base + "/#import");
    await page.locator("#importPick").waitFor();
    assert.equal(await page.locator("#importDrop button:visible").count(), 1, "one control until it is opened");
    assert.equal(await page.locator("#importMenu").isVisible(), false);
    await page.locator("#importPick").click();
    assert.deepEqual((await page.locator("#importMenu [data-pick]").allInnerTexts()).map((x) => x.split("\n")[0]), ["Files", "A folder"]);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#importMenu").isVisible(), false, "Escape closes it");
    await page.locator("#importPick").click();
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator('#importMenu [data-pick="importFolder"]').click()]);
    assert.equal(await chooser.element().evaluate((el) => el.id), "importFolder", "the folder entry opens the folder picker");
    assert.equal(await page.locator("#importMenu").isVisible(), false, "choosing closes the menu");
    await page.locator("#importPick").click();
    const [files] = await Promise.all([page.waitForEvent("filechooser"), page.locator('#importMenu [data-pick="importFile"]').click()]);
    assert.equal(await files.element().evaluate((el) => el.id), "importFile", "the files entry opens the files picker");
    assert.equal(files.isMultiple(), true, "several files allowed");
  });
});

test("e2e: import page with no past imports says so", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/imports*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "[]" }));
    await page.goto(base + "/#import");
    await page.locator("#importPick").waitFor();
    await page.locator("#pastImports .empty-hint").waitFor();
    assert.match(await page.locator("#pastImports .empty-hint").textContent() ?? "", /No imports with measured values yet/);
  });
});

test("e2e: the import page keeps the review while the page refreshes around it", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/import/plan", (r) => r.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "stub warning" }) }));
    await page.goto(base + "/#import");
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await page.waitForFunction(() => document.querySelector("#importPlan .import-warning") !== null);
    await page.evaluate(() => refreshLeftPane()); // what a list reload or a selection change does
    assert.match(await page.locator("#importPlan").textContent() ?? "", /stub warning/);
  });
});

test("e2e: setupSteps marks a step done only when its relation has items", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base);
    const out = await page.evaluate(() => {
      const rel = (label, n) => ({ label, items: Array.from({ length: n }, (_, i) => ({ id: `x${i}`, label: `x${i}` })) });
      return {
        full: setupSteps({ structure: { variables: [{ id: "v", label: "v", count: 3 }] }, relations: [rel("Scientific objects", 20), rel("Factors", 1), rel("Facilities", 2), rel("Organizations", 1), rel("Projects", 1), rel("Scientific supervisors", 1), rel("Shared with", 1), rel("Annotations", 1)] }).map(s => [s.label, s.done]),
        empty: setupSteps({ relations: [rel("Scientific objects", 0)] }).map(s => [s.label, s.done]),
        none: setupSteps(undefined).map(s => s.done),
      };
    });
    assert.deepEqual(out.full, [["Data", true], ["Scientific Objects", true], ["Factors", true], ["Facilities", true], ["Organizations", true], ["Projects", true], ["Persons", true], ["Groups", true], ["Annotations", true]]);
    assert.deepEqual(out.empty.map(([, d]) => d), [false, false, false, false, false, false, false, false, false]);
    assert.deepEqual(out.none, [false, false, false, false, false, false, false, false, false]);
  });
});

const SETUP_DETAIL = { relations: [{ label: "Scientific objects", items: [{ id: "so1", type: "scientific_object", label: "P1" }] }, { label: "Factors", items: [{ id: "phis:id/factor/f0", type: "factor", label: "Existing factor" }] }] };
async function setupStubs(page: import("playwright").Page) {
  await page.route("**/api/experiments", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(TWO_TRIALS) }));
  await page.route("**/api/node-detail**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(SETUP_DETAIL) }));
}

test("e2e: set up page can create an experiment, and then shows its steps", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    let sent: any = null;
    await page.route("**/api/create", (r) => { sent = r.request().postDataJSON(); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "phis:id/experiment/new", type: "experiment", label: "Fresh trial" }) }); });
    await page.goto(base + "/#setup");
    await page.locator("#setupNew").click();
    const form = page.locator("dialog.create-dialog");
    await form.locator("input[name=name]").fill("Fresh trial");
    await form.locator("input[name=objective]").fill("Test");
    await form.locator("input[name=start_date]").fill("2026-10-22");
    await form.locator("button[value=ok]").click();
    await page.locator("#pageBody .setup-step").first().waitFor();
    assert.equal(sent.type, "experiment");
    assert.deepEqual(sent.links, []);
    assert.match(await page.locator("#pageBody .overview-h").first().textContent() ?? "", /Fresh trial/);
  });
});

test("e2e: set up page separates what is required from what is optional", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    await page.goto(base + "/#setup");
    await page.locator("#pageBody .row", { hasText: "Barley 2024" }).click();
    await page.locator("#pageBody .setup-step").first().waitFor();
    assert.deepEqual(await page.locator("#pageBody .setup-required .setup-label").allTextContents(), ["Data", "Scientific Objects"]);
    assert.equal(await page.locator("#pageBody .setup-optional").isVisible(), false, "optional steps start folded");
    await page.locator("#pageBody .setup-optional-head").click();
    assert.deepEqual(await page.locator("#pageBody .setup-optional .setup-label").allTextContents(), ["Factors", "Facilities", "Organizations", "Projects", "Persons", "Groups", "Annotations"]);
    assert.match(await page.locator("#pageBody .setup-optional-head").textContent() ?? "", /Optional/);
  });
});

const TWO_FACTORS = [
  { id: "phis:id/factor/f1", type: "factor", label: "Irrigation" },
  { id: "phis:id/factor/f2", type: "factor", label: "Sowing density" },
];
async function openAdding(page: import("playwright").Page, base: string, step: string, route: string, items: unknown[]) {
  await setupStubs(page);
  await page.route(route, (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(items) }));
  await page.goto(base + "/#setup");
  await page.locator("#pageBody .row", { hasText: "Barley 2024" }).click();
  const stepRow = page.locator("#pageBody .setup-step").filter({ has: page.locator(".setup-label", { hasText: new RegExp(`^${step}$`) }) });
  if (!(await stepRow.isVisible())) await page.locator("#pageBody .setup-optional-head").click();
  await stepRow.locator(".setup-go").click();
  await page.waitForFunction(() => document.body.dataset.view === "adding");
}
const TWO_OBJECTS = [
  { id: "phis:id/so/o1", type: "scientific_object", label: "Plant A" },
  { id: "phis:id/so/o2", type: "scientific_object", label: "Plant B" },
];
const openAddingFactors = (page: import("playwright").Page, base: string) => openAdding(page, base, "Factors", "**/api/factors", TWO_FACTORS);

test("e2e: a set up step locks Browse into adding to the trial: no navigation, no selection pane, Cancel or Done", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openAdding(page, base, "Scientific Objects", "**/api/scientific-objects", TWO_OBJECTS);
    assert.match(await page.locator("#pageBody").textContent() ?? "", /Adding Scientific Objects to Barley 2024/);
    assert.equal(await page.locator("#selectionPane").isVisible(), false);
    assert.equal(await page.locator(".crumbs").isVisible(), false);
    assert.equal(await page.locator("#mainnav").evaluate((el) => getComputedStyle(el).pointerEvents), "none");
    assert.deepEqual(await page.locator("#addingList .row .row-label").allTextContents(), ["Plant A", "Plant B"]);
    assert.equal(await page.locator("#addingCancel").isVisible(), true);
    assert.equal(await page.locator("#addingDone").isVisible(), true);
  });
});

test("e2e: adding — + New only queues the item; Done creates it linked to the trial, Cancel creates nothing", async () => {
  for (const finish of ["Done", "Cancel"]) {
    await withServerAndBrowser(async (base, page) => {
      const sent: any[] = [];
      await page.route("**/api/create", (r) => { sent.push(r.request().postDataJSON()); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "phis:id/factor/f9", type: "factor", label: "Temperature" }) }); });
      await openAddingFactors(page, base);
      await page.locator("#addingNew").click();
      const form = page.locator("dialog.create-dialog");
      await form.locator("input[name=name]").fill("Temperature");
      await form.locator("textarea[name=levels]").fill("cold\nwarm");
      await form.locator("button[value=ok]").click();
      await page.locator("#addingPending .row").first().waitFor();
      assert.match(await page.locator("#addingPending").textContent() ?? "", /Temperature/);
      assert.equal(sent.length, 0, "nothing is created while you are still choosing");
      assert.equal(await page.evaluate(() => document.body.dataset.view), "adding"); // still locked in
      await page.locator(`#adding${finish}`).click();
      await page.waitForFunction(() => document.body.dataset.view === "setup");
      if (finish === "Done") {
        assert.equal(sent.length, 1);
        assert.equal(sent[0].type, "factor");
        assert.deepEqual(sent[0].links.map((l: any) => l.id), ["phis:id/experiment/e1"]);
      } else assert.equal(sent.length, 0, "Cancel leaves PHIS untouched");
    });
  }
});

test("e2e: adding — picked rows are linked on Done, Cancel links nothing", async () => {
  for (const finish of ["Done", "Cancel"]) {
    await withServerAndBrowser(async (base, page) => {
      const links: any[] = [];
      await page.route("**/api/link", (r) => { links.push(r.request().postDataJSON()); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ touched: [], linkedPairs: 1 }) }); });
      await openAdding(page, base, "Scientific Objects", "**/api/scientific-objects", TWO_OBJECTS);
      await page.locator("#addingList .row", { hasText: "Plant A" }).click();
      assert.equal(await page.locator("#addingList .row.picked").count(), 1);
      assert.match(await page.locator("#addingPicked").textContent() ?? "", /Plant A/);
      await page.locator(`#adding${finish}`).click();
      await page.waitForFunction(() => document.body.dataset.view === "setup");
      if (finish === "Done") assert.deepEqual(links[0].items.map((i: any) => i.id), ["phis:id/experiment/e1", "phis:id/so/o1"]);
      else assert.equal(links.length, 0);
    });
  }
});

test("e2e: a trial's Factors step lists the existing factors to pick from (PHIS lets experiments share one) as well as + New", async () => {
  await withServerAndBrowser(async (base, page) => {
    const links: any[] = [];
    await page.route("**/api/link", (r) => { links.push(r.request().postDataJSON()); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ touched: [], linkedPairs: 1 }) }); });
    await openAddingFactors(page, base);
    assert.deepEqual(await page.locator("#addingList .row .row-label").allTextContents(), ["Irrigation", "Sowing density"]);
    assert.doesNotMatch(await page.locator("#pageBody").textContent() ?? "", /belongs to one experiment/);
    assert.equal(await page.locator("#addingNew").isVisible(), true);
    await page.locator("#addingList .row", { hasText: "Irrigation" }).click();
    await page.locator("#addingDone").click();
    await page.waitForFunction(() => document.body.dataset.view === "setup");
    assert.deepEqual(links[0].items.map((i: any) => i.id), ["phis:id/experiment/e1", "phis:id/factor/f1"], "the picked factor is linked to the trial, not copied");
  });
});

const GERMPLASM = [
  { id: "phis:id/germ/s1", type: "germplasm", label: "Barley" },
  { id: "phis:id/germ/v1", type: "germplasm", label: "Golden", parent: "phis:id/germ/s1" },
  { id: "phis:id/germ/s2", type: "germplasm", label: "Wheat" },
];
test("e2e: germplasm is set on the scientific objects while adding them, chosen in a sub-menu like Browse's germplasm list", async () => {
  await withServerAndBrowser(async (base, page) => {
    const links: any[] = [];
    await page.route("**/api/link", (r) => { links.push(r.request().postDataJSON()); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ touched: [], linkedPairs: 1 }) }); });
    await page.route("**/api/germplasm", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(GERMPLASM) }));
    await openAdding(page, base, "Scientific Objects", "**/api/scientific-objects", TWO_OBJECTS);
    await page.locator("#addingList .row", { hasText: "Plant A" }).click();
    await page.locator("#addingGermplasm").click();
    // the sub-menu: species first (a variety does not swallow the list), crumbs only within germplasm
    assert.deepEqual(await page.locator("#germplasmList .row .row-label").allTextContents(), ["Barley", "Wheat"]);
    assert.deepEqual((await page.locator("#germCrumbs .crumb").allTextContents()).map((c) => c.trim()), ["Germplasm"]);
    await page.locator("#germplasmList .row", { hasText: "Barley" }).locator(".row-open").click();
    assert.deepEqual(await page.locator("#germplasmList .row .row-label").allTextContents(), ["Golden"]);
    assert.deepEqual((await page.locator("#germCrumbs .crumb").allTextContents()).map((c) => c.trim()), ["Germplasm", "Barley"]);
    await page.locator("#germplasmList .row", { hasText: "Golden" }).click();
    assert.match(await page.locator("#addingGermplasm").textContent() ?? "", /Golden/);
    await page.locator("#addingDone").click();
    await page.waitForFunction(() => document.body.dataset.view === "setup");
    assert.deepEqual(links[0].items.map((i: any) => i.id), ["phis:id/experiment/e1", "phis:id/so/o1"]);
    assert.deepEqual(links[1].items.map((i: any) => i.id), ["phis:id/so/o1", "phis:id/germ/v1"]);
    assert.deepEqual(links[1].experiments, ["phis:id/experiment/e1"]);
  });
  await withServerAndBrowser(async (base, page) => {
    await openAddingFactors(page, base);
    assert.equal(await page.locator("#addingGermplasm").count(), 0);
    await page.locator("#addingCancel").click();
    await page.waitForFunction(() => document.body.dataset.view === "setup");
    await page.locator("#pageBody .setup-optional-head").click();
    assert.equal(await page.locator("#pageBody .setup-label", { hasText: /^Germplasm$/ }).count(), 0);
  });
});

test("e2e: the germplasm sub-menu goes back without choosing", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/germplasm", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(GERMPLASM) }));
    await openAdding(page, base, "Scientific Objects", "**/api/scientific-objects", TWO_OBJECTS);
    await page.locator("#addingGermplasm").click();
    await page.locator("#germplasmBack").click();
    assert.equal(await page.locator("#addingList").isVisible(), true);
    assert.match(await page.locator("#addingGermplasm").textContent() ?? "", /None|Choose/);
  });
});

test("e2e: Set up's Import button is a file chooser; the review fills in on the Set up page itself, into this experiment (its name is used)", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    let header = "";
    await page.route("**/api/import/plan", (r) => { header = r.request().headers()["x-import-edits"] ?? ""; return r.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "stub" }) }); });
    await page.goto(base + "/#setup");
    await page.locator("#pageBody .row", { hasText: "Barley 2024" }).click();
    const row = page.locator("#pageBody .setup-required .setup-step", { hasText: "Data" });
    assert.equal(await row.locator(".setup-info").count(), 0, "nothing measured yet: no summary");
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#pageBody .setup-step[data-step="Data"] .row-type')!).opacity === "0"); // the description shows on hover only
    assert.equal(await page.locator("#setupDrop").count(), 0, "no drop box on Set up");
    await idle(page); // the page is drawn again when the trial's details arrive; click after that
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("#setupImport").click()]);
    await chooser.setFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await page.waitForFunction(() => document.querySelector("#importPlan .import-warning") !== null);
    assert.equal(await page.evaluate(() => document.body.dataset.view), "setup", "the page stays on Set up");
    assert.match(await page.locator("#pageBody .setup-import").textContent() ?? "", /Importing into Barley 2024/);
    assert.ok(await page.locator("#pageBody .setup-required").isVisible(), "the steps stay under the review");
    assert.deepEqual(JSON.parse(decodeURIComponent(header)), { experiment: { name: "Barley 2024" } });
  });
});

test("e2e: Set up says whether the trial is an existing one or a new one, and the page says when it is a test instance", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    await page.route("**/api/instance", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ host: "phis-test.pheno.no", test: true }) }));
    await page.route("**/api/create", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "phis:id/experiment/new1", type: "experiment", label: "Fresh" }) }));
    await page.goto(base + "/#setup");
    await page.waitForFunction(() => /test server/.test(document.querySelector(".subtitle")?.textContent ?? ""));
    assert.match(await page.locator(".subtitle").textContent() ?? "", /phis-test\.pheno\.no \(test server\)/);
    assert.match(await page.locator("#pageBody").textContent() ?? "", /Start a new trial/);
    await page.locator("#pageBody .row", { hasText: "Barley 2024" }).click();
    assert.match(await page.locator("#pageBody .setup-pill").textContent() ?? "", /Existing trial/);
    await page.locator("#setupOther").click();
    await page.locator("#setupNew").click();
    const form = page.locator("dialog.create-dialog");
    await form.locator("input[name=name]").fill("Fresh");
    await form.locator("input[name=objective]").fill("Test");
    await form.locator("input[name=start_date]").fill("2026-10-22");
    await form.locator("button[value=ok]").click();
    await page.locator("#pageBody .setup-pill.new").waitFor();
    assert.match(await page.locator("#pageBody .setup-pill").textContent() ?? "", /New trial/);
  });
});

test("e2e: the menu's plain-words hint shows only when the row is hovered", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    const hint = page.locator("#explorerPane .row-main.cat .row-type").first();
    await hint.waitFor({ state: "attached" });
    assert.equal(await hint.evaluate((el) => getComputedStyle(el).opacity), "0");
    await hint.locator("xpath=ancestor::div[contains(@class,'row')][1]").hover();
    await page.waitForFunction(() => Number(getComputedStyle(document.querySelector("#explorerPane .row-main.cat .row-type")!).opacity) > 0.9);
  });
});

test("e2e: the click / ctrl / shift hint only shows where it applies (Browse)", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await page.locator(".hint-banner").waitFor({ state: "visible" });
    for (const v of ["overview", "setup", "import"]) {
      await page.goto(base + "/#" + v);
      await page.waitForFunction((x) => document.body.dataset.view === x, v);
      assert.equal(await page.locator(".hint-banner").isVisible(), false, `hidden on ${v}`);
    }
  });
});

test("e2e: an import into a trial fills the Set up steps themselves: the values under Data, the objects and germplasm under Scientific Objects, one button at the bottom", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const plan = { instrument: "TraitFinder (PlantEye)", experiment: { name: "Barley 2024", startDate: "2025-10-22", exists: true },
      germplasm: { existing: [{ name: "Bean", id: "g1" }], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [{ name: "Treatment", levels: ["15C", "18C"] }], vocabulary: [],
      variables: { existing: ["NDVI"], missing: [], parts: [] }, objects: { count: 3, kinds: [{ type: "plant", count: 3 }], sample: [] }, warnings: [],
      measurements: { count: 12, objects: 3, variables: 1, days: 4, first: "2025-10-22", last: "2025-11-01", skipped: { empty: 0, notNumbers: { count: 0, examples: [] }, contradictions: { count: 0, examples: [] } } },
      original: { experiment: { name: "Barley 2024", startDate: "2025-10-22" }, germplasm: ["Bean"], factors: [{ name: "Treatment", levels: ["15C", "18C"] }], variables: [], codes: { Bean: "G1" } }, edits: {} };
    await page.route("**/api/import/plan", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(plan) }));
    await page.goto(base + "/#setup");
    await page.locator("#pageBody .row", { hasText: "Barley 2024" }).click();
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("#setupImport").click()]);
    await chooser.setFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    const step = (name: string) => page.locator(`#pageBody .setup-step[data-step="${name}"]`);
    await step("Data").locator(".setup-preview").waitFor();
    assert.match(await step("Data").locator(".setup-preview").textContent() ?? "", /12 values/);
    assert.match(await step("Scientific Objects").locator(".setup-preview").textContent() ?? "", /New: 3.*Already in PHIS, reused: 1/s);
    assert.match(await step("Factors").locator(".setup-preview").textContent() ?? "", /Treatment: 2 levels/);
    assert.equal(await page.locator("#pageBody .setup-optional-box").evaluate((el) => (el as HTMLDetailsElement).open), true, "Factors is opened to show what the file brings");
    assert.equal(await page.locator("#pageBody .import-section h3").first().isVisible() && await page.locator("#pageBody .setup-preview .import-section h3 .h-title").first().isVisible(), false, "a section's own title is not repeated inside its step");
    assert.equal(await page.locator("#pageBody #importRunBtn").count(), 1, "one button writes it");
    await step("Factors").locator(".setup-go").click();
    await page.locator("#addingCancel").click();
    await step("Data").locator(".setup-preview").waitFor();
    assert.match(await step("Data").locator(".setup-preview").textContent() ?? "", /12 values/, "the review is still there after a trip to add something");
    await step("Scientific Objects").locator('.import-edit[data-edit="germplasm"]').click();
    assert.equal(await step("Scientific Objects").locator('input[data-code="Bean"]').inputValue(), "G1", "the code can be edited there too");
    await step("Scientific Objects").locator(".import-editor [data-act=cancel]").click();
    await page.route("**/api/import/run**", (r) => r.fulfill({ status: 200, contentType: "application/x-ndjson", body: JSON.stringify({ result: { experiment: { id: "phis:id/experiment/e1", type: "experiment", label: "Barley 2024" }, created: { objects: 3, factors: 0, germplasm: 0, values: 12 } } }) + "\n" }));
    await page.locator("#importRunBtn").click();
    await page.locator("#importSetupBtn").waitFor();
    assert.equal(await page.locator("#pageBody .setup-preview").count(), 0, "after the run the steps show what PHIS now holds, not the preview");
    assert.equal(await page.locator("#pageBody #setupImport").count(), 1, "and Import more is back");
    assert.equal(await page.locator("#importFooter").isVisible(), true, "while the result stays");
  });
});

test("e2e: with no trial chosen, Set up only offers to pick or create an experiment (import has its own page)", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    await page.goto(base + "/#setup");
    await page.locator("#setupNew").waitFor();
    assert.equal(await page.locator("#setupImport").count(), 0);
    assert.equal(await page.locator("#setupFile").count(), 0);
  });
});

test("e2e: after an import, one button goes to Set up for that experiment", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const plan = { instrument: "TraitFinder (PlantEye)", experiment: { name: "Barley 2024", startDate: "2025-10-22", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [{ name: "Replicate", levels: ["1"] }], vocabulary: [],
      variables: { existing: [], missing: ["NDVI Average"], parts: [] }, objects: { count: 3, kinds: [{ type: "plant", count: 3 }], sample: [] }, warnings: [] };
    await page.route("**/api/import/plan", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(plan) }));
    await page.route("**/api/import/run**", (r) => r.fulfill({ status: 200, contentType: "application/x-ndjson", body: JSON.stringify({ result: { experiment: { id: "phis:id/experiment/e1", type: "experiment", label: "Barley 2024" }, created: { objects: 1, factors: 0, germplasm: 0 } } }) + "\n" }));
    await page.goto(base + "/#import");
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await page.locator("#importRunBtn").click();
    await page.locator("#importSetupBtn").click();
    await page.waitForFunction(() => document.body.dataset.view === "setup");
    assert.match(await page.locator("#pageBody .overview-h").first().textContent() ?? "", /Barley 2024/);
  });
});

test("e2e: the adding list shows the click / shift+click hint, without the Browse-only parts", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openAddingFactors(page, base);
    assert.equal(await page.locator(".hint-banner").isVisible(), true);
    const shown = (await page.locator(".hint-banner .tip:visible").getAttribute("title"))!;
    assert.match(shown, /Click: select/);
    assert.match(shown, /Shift\+click: a range/);
    assert.doesNotMatch(shown, /Ctrl|open/);
  });
});

test("e2e: Done says everything it did: what it created and what it linked", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/scientific-object-types", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: "vocabulary:Plant", label: "Plant" }]) }));
    await page.route("**/api/create", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "phis:id/so/o9", type: "scientific_object", label: "Plant C" }) }));
    await page.route("**/api/link", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ touched: [], linkedPairs: 2 }) }));
    await openAdding(page, base, "Scientific Objects", "**/api/scientific-objects", TWO_OBJECTS);
    await page.locator("#addingList .row", { hasText: "Plant A" }).click();
    await page.locator("#addingList .row", { hasText: "Plant B" }).click();
    await page.locator("#addingNew").click();
    const form = page.locator("dialog.create-dialog");
    await form.locator("input[name=name]").fill("Plant C");
    for (const f of await form.locator("select[required]").all()) await f.selectOption({ index: 1 });
    await form.locator("button[value=ok]").click();
    await page.locator("#addingDone").click();
    await page.waitForFunction(() => document.body.dataset.view === "setup");
    const toast = (await page.locator("#toast").textContent()) ?? "";
    assert.match(toast, /created Plant C/i);
    assert.match(toast, /linked Plant A and Plant B/i);
  });
});

test("e2e: adding shows what the experiment already has for that step, read-only", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openAddingFactors(page, base);
    assert.match(await page.locator("#addingExisting").textContent() ?? "", /Existing factor/);
    assert.equal(await page.locator("#addingExisting .sel-remove").count(), 0);
  });
});

test("e2e: annotations are written for the experiment (new only), organizations can be picked", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openAdding(page, base, "Annotations", "**/api/annotations", []);
    assert.equal(await page.locator("#addingList").count(), 0);
    assert.equal(await page.locator("#addingNew").isVisible(), true);
  });
  await withServerAndBrowser(async (base, page) => {
    await openAdding(page, base, "Organizations", "**/api/organizations", [{ id: "phis:id/org/o1", type: "organization", label: "NMBU" }]);
    assert.deepEqual(await page.locator("#addingList .row .row-label").allTextContents(), ["NMBU"]);
  });
});

test("e2e: persons are picked with a role and cannot be created from an experiment", async () => {
  await withServerAndBrowser(async (base, page) => {
    const links: any[] = [];
    await page.route("**/api/link", (r) => { links.push(r.request().postDataJSON()); return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ touched: [], linkedPairs: 1 }) }); });
    await openAdding(page, base, "Persons", "**/api/persons", [{ id: "phis:id/person/p1", type: "person", label: "Ada Lovelace" }]);
    assert.equal(await page.locator("#addingNew").count(), 0);
    assert.match(await page.locator("#pageBody").textContent() ?? "", /Persons.*first|make the person first/i);
    const roles = await page.locator("#addingRole option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
    assert.ok(roles.length >= 2, "a role to choose");
    await page.locator("#addingList .row", { hasText: "Ada" }).click();
    await page.locator("#addingRole").selectOption(roles[1]);
    await page.locator("#addingDone").click();
    await page.waitForFunction(() => document.body.dataset.view === "setup");
    assert.equal(links[0].role, roles[1]);
  });
});

test("e2e: set up reads the experiment again after an import, so the boxes fill in", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/experiments", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(TWO_TRIALS) }));
    let calls = 0;
    await page.route("**/api/node-detail**", (r) => { calls++; return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(SETUP_DETAIL) }); });
    await page.goto(base + "/#setup");
    await page.locator("#pageBody .row", { hasText: "Barley 2024" }).click();
    await page.locator("#pageBody .setup-step").first().waitFor();
    await idle(page);
    const before = calls;
    await page.evaluate(() => afterImport({ experiment: { id: "phis:id/experiment/e1" } }));
    await page.waitForFunction(() => document.body.dataset.view === "setup");
    await idle(page);
    assert.ok(calls > before, "the experiment's details were fetched again");
  });
});

test("e2e: set up shows which resources are actually used: a count and the first few names, and the data totals", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/experiments", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(TWO_TRIALS) }));
    const objs = ["P1", "P2", "P3", "P4", "P5", "P6"].map((n) => ({ id: `so-${n}`, type: "scientific_object", label: n }));
    await page.route("**/api/node-detail**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      relations: [{ label: "Scientific objects", items: objs }, { label: "Factors", items: [{ id: "f1", type: "factor", label: "Irrigation" }] }],
      structure: { variables: [{ id: "v1", label: "NDVI", count: 100 }, { id: "v2", label: "GLI", count: 20 }] },
    }) }));
    await page.goto(base + "/#setup");
    await page.locator("#pageBody .row", { hasText: "Barley 2024" }).click();
    const objectsRow = page.locator("#pageBody .setup-required .setup-step").filter({ has: page.locator(".setup-label", { hasText: /^Scientific Objects$/ }) });
    await objectsRow.locator(".setup-chip").first().waitFor();
    assert.deepEqual(await objectsRow.locator(".setup-chip").allTextContents(), ["P1", "P2", "P3", "P4"]);
    assert.match(await objectsRow.locator(".setup-more").textContent() ?? "", /\+2 more/);
    const dataRow = page.locator("#pageBody .setup-required .setup-step", { hasText: "Data" });
    assert.match(await dataRow.textContent() ?? "", /120 measured values/);
    assert.match(await dataRow.textContent() ?? "", /2 variables/);
    await page.locator("#pageBody .setup-optional-head").click();
    const factorsRow = page.locator("#pageBody .setup-optional .setup-step").filter({ has: page.locator(".setup-label", { hasText: /^Factors$/ }) });
    assert.deepEqual(await factorsRow.locator(".setup-chip").allTextContents(), ["Irrigation"]);
  });
});

test("e2e: shift-click picks a range in the adding list", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openAdding(page, base, "Scientific Objects", "**/api/scientific-objects", [
      ...TWO_OBJECTS, { id: "phis:id/so/o3", type: "scientific_object", label: "Plant C" }, { id: "phis:id/so/o4", type: "scientific_object", label: "Plant D" }]);
    await page.locator("#addingList .row", { hasText: "Plant A" }).click();
    await page.locator("#addingList .row", { hasText: "Plant C" }).click({ modifiers: ["Shift"] });
    assert.deepEqual(await page.locator("#addingList .row.picked .row-label").allTextContents(), ["Plant A", "Plant B", "Plant C"]);
  });
});

test("e2e: a factor row says which experiment it belongs to, so two factors with one name can be told apart", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/experiments", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(TWO_TRIALS) }));
    await page.route("**/api/factors", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([
      { id: "phis:id/factor/a", type: "factor", label: "Treatment", scope: "phis:id/experiment/e1" },
      { id: "phis:id/factor/b", type: "factor", label: "Treatment", scope: "phis:id/experiment/e2" },
    ]) }));
    await page.goto(base + "/#browse");
    await openRow(page, "Scientific Information");
    await openRow(page, "Factors");
    const lines = await page.locator("#rowlist .row .row-type").allTextContents();
    assert.match(lines[0], /in Barley 2024/);
    assert.match(lines[1], /in Bean 2025/);
    assert.match(await page.locator("#rowlist").textContent() ?? "", /Treatment/);
  });
});

test("e2e: a scientific object row names the experiments it is in, so objects with one name can be told apart", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/experiments", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(TWO_TRIALS) }));
    await page.route("**/api/scientific-objects", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([
      { id: "phis:id/so/a", type: "scientific_object", label: "B1-C1", scope: ["phis:id/experiment/e1"] },
      { id: "phis:id/so/b", type: "scientific_object", label: "B1-C1", scope: ["phis:id/experiment/e1", "phis:id/experiment/e2"] },
      { id: "phis:id/so/c", type: "scientific_object", label: "B1-C1" },
    ]) }));
    await page.goto(base + "/#browse");
    await openRow(page, "Scientific Information");
    await openRow(page, "Scientific Objects");
    const lines = await page.locator("#rowlist .row .row-type").allTextContents();
    assert.match(lines[0], /in Barley 2024$/);
    assert.match(lines[1], /in Barley 2024, Bean 2025$/);
    assert.doesNotMatch(lines[2], / in /, "in no experiment: nothing to say");
  });
});

test("e2e: a row that names its experiments keeps its whole label, wraps the experiments under it and never scrolls sideways", async () => {
  await withServerAndBrowser(async (base, page) => {
    const names = ["traitfinder - test 2", "NMBU_ProteinBar_251022", "ProBarVoll – 2025-04-25"];
    await page.route("**/api/experiments", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(names.map((n, i) => ({ id: `phis:id/experiment/x${i}`, type: "experiment", label: n }))) }));
    await page.route("**/api/scientific-objects", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(
      Array.from({ length: 12 }, (_, i) => ({ id: `phis:id/so/${i}`, type: "scientific_object", label: `B1-C${i}`, scope: names.map((_, k) => `phis:id/experiment/x${k}`) }))) }));
    await page.goto(base + "/#browse");
    await openRow(page, "Scientific Information");
    await openRow(page, "Scientific Objects");
    const m = await page.evaluate(() => {
      const row = document.querySelector("#rowlist .row[data-id]")!;
      const label = row.querySelector(".row-label") as HTMLElement, type = row.querySelector(".row-type") as HTMLElement, list = document.getElementById("rowlist")!;
      return { cut: label.scrollWidth > label.clientWidth, labelBottom: label.getBoundingClientRect().bottom, typeTop: type.getBoundingClientRect().top, sideways: list.scrollWidth > list.clientWidth, text: type.textContent };
    });
    assert.equal(m.cut, false, "the label is not cut off");
    assert.ok(m.typeTop >= m.labelBottom - 1, "the experiments sit under the label");
    assert.equal(m.sideways, false, "no sideways scroll");
    assert.match(m.text ?? "", /in traitfinder - test 2, NMBU_ProteinBar_251022, ProBarVoll – 2025-04-25/);
  });
});

test("e2e: a selection made in Browse survives a visit to Overview", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/experiments", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(TWO_TRIALS) }));
    await page.goto(base + "/#browse");
    await page.locator("#rowlist .row").first().waitFor();
    await openRow(page, "Scientific Organization");
    await openRow(page, "Experiments");
    await page.locator("#rowlist .row", { hasText: "Bean 2025" }).click();
    await page.locator("#mainnav a", { hasText: "Overview" }).click();
    await page.waitForFunction(() => document.body.dataset.view === "overview");
    await page.locator("#mainnav a", { hasText: "Browse" }).click();
    await page.waitForFunction(() => document.body.dataset.view === "browse");
    assert.match(await page.locator("#selList").textContent() ?? "", /Bean 2025/);
  });
});

test("e2e: browse top level follows PHIS's own menu order", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await page.locator("#rowlist .row").first().waitFor();
    const labels = await page.locator("#rowlist .row .row-label").allTextContents();
    assert.equal(labels[0], "Scientific Organization");
  });
});

test("e2e: an experiment's Data files tab shows its 3D scans as the day-by-block grid, with no Remove on the scans (that is the selection's job)", async () => {
  const noFactor = { truncated: false, variables: [], factors: [], other: [{ id: "so-1", label: "Plant 1" }] };
  await withServerAndBrowser(async (base, page) => {
    const tops = (n: number) => Array.from({ length: n }, (_, i) => ({ plant: "so-" + (i + 1), name: "B1-C" + (i + 1), id: "t" + i }));
    const scans = [
      { scan: "1_a", scanned: "so-b", name: "Block 1", date: "2026-01-01T10:00:00Z", tops: tops(3) },
      { scan: "2_a", scanned: "so-b", name: "Block 1", date: "2026-01-02T10:00:00Z", tops: tops(1) },
    ];
    await page.route("**/api/scans/grid*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ scans }) }));
    await page.route("**/api/scans/content*", (r) => r.fulfill({ status: 200, contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64") }));
    await openStructuredExperiment(page, base, null, noFactor);
    assert.equal(await page.locator("[data-exp-scans]").count(), 0, "the Overview does not hold the scans");
    await page.click('.dtab[data-dtab="files"]');
    const box = page.locator("[data-exp-scans]");
    await box.locator(".scan-grid").waitFor();
    assert.deepEqual(await box.locator("tbody th").allInnerTexts(), ["2 Jan", "1 Jan"]);
    assert.equal(await box.locator(".scan-pic").count(), 4);
    assert.equal(await box.locator(".scan-remove").count(), 0, "no Remove on the scans");
  });
});

test("e2e: an object's page and its experiment's page list the other files PHIS holds there", async () => {
  const noFactor = { truncated: false, variables: [], factors: [], other: [{ id: "so-1", label: "Plant 1" }] };
  const files = [
    { id: "n-jpg", name: "side.jpg", date: "2026-01-04T10:00:00Z", target: "so-1", targetName: "B1-C1", image: true },
    { id: "n-xlsx", name: "harvest.xlsx", date: "2026-01-05T10:00:00Z", target: "exp-1", targetName: "", image: false },
  ];
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const asked: string[] = [];
    await page.route("**/api/files?*", (r) => { const q = new URL(r.request().url()).searchParams; asked.push(`${q.get("experiment")} ${q.get("target")}`); return r.fulfill(json({ files: q.get("target") === "so-1" ? files.slice(0, 1) : q.get("target") ? [] : files })); });
    await page.route("**/api/scans/grid*", (r) => r.fulfill(json({ scans: [] })));
    await openStructuredExperiment(page, base, null, noFactor);
    await page.click('.dtab[data-dtab="files"]');
    const exp = page.locator("[data-exp-files]");
    await exp.locator(".scan-row").first().waitFor();
    assert.match((await exp.locator(".rel-label").textContent())!, /^Other files in PHIS · 2 /);
    assert.match(await exp.locator(".scan-row").first().innerText(), /side\.jpg\s+on B1-C1 · 4 Jan 2026/);
    assert.deepEqual(await exp.locator(".scan-row .btn").allInnerTexts(), ["View", "Download"]);
    assert.match((await exp.locator(".scan-row a.btn").getAttribute("href"))!, /api\/scans\/content\?id=n-xlsx$/);

    const box = (id: string, label: string) => ({ id, type: "experiment", label, name: "B1-C1", groups: [] });
    await page.route("**/api/node-detail*", (r) => r.fulfill(json({ uri: "so-1", actions: [], relations: [{ label: "In experiments", field: "experiment", items: [box("exp-1", "Trial one")] }] })));
    await page.route("**/api/photos?**", (r) => r.fulfill(json({ photos: [] })));
    await page.route("**/api/scans?object=*", (r) => r.fulfill(json({ scans: [] })));
    await page.evaluate(() => openNode({ id: "so-1", type: "scientific_object", label: "B1-C1" }));
    const mine = page.locator("[data-files-exp]");
    await mine.locator(".scan-row").first().waitFor();
    assert.match((await mine.locator(".rel-label").textContent())!, /^Other files in PHIS · 1 /);
    assert.doesNotMatch(await mine.innerText(), / on /, "an object's own list does not repeat the object");
    assert.ok(asked.includes("exp-1 so-1"));

    await page.route("**/api/node-detail*", (r) => r.fulfill(json({ uri: "so-2", actions: [], relations: [{ label: "In experiments", field: "experiment", items: [box("exp-1", "Trial one")] }] })));
    await page.evaluate(() => openNode({ id: "so-2", type: "scientific_object", label: "B1-C2" }));
    await idle(page);
    assert.equal(await page.locator("[data-files-exp]").count(), 0, "no block when there are no files");
  });
});

test("e2e: a native PlantEye .ply is prepared once: views per plant pointing at the original, then Open 3D view", async () => {
  const { ply } = await import("./fixtures/scan-fixtures.ts");
  const point = (y: number, unit: number) => ({ x: y % 3, y, z: y % 5, unit });
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    let bytes = Buffer.from(ply([point(0, 6), point(1, 6), point(50, 7), point(51, 7)]));
    let prepared = false;
    const sent: string[] = [];
    const extra = { filename: "3_20260102T030405_full.ply", date: "2026-01-02T03:04:05Z", target: "so-b", experiment: "exp-a", image: false, byPortal: false };
    await page.route("**/api/node-detail?type=data_file*", (r) => r.fulfill(json({ uri: "nat-1", actions: [], facts: [{ label: "Kind", value: "raw file (.ply)" }], relations: [], extra })));
    await page.route("**/api/scans/prepared*", (r) => r.fulfill(json(prepared ? { prepared: true, experiment: "exp-a", scanned: "so-b", scan: "3_20260102T030405", object: "so-1" } : { prepared: false })));
    await page.route("**/api/scans/content*", (r) => r.fulfill({ status: 200, contentType: "application/octet-stream", body: bytes }));
    await page.route("**/api/scans/targets*", (r) => r.fulfill(json([{ id: "so-b", name: "Block 3", parent: null }, { id: "so-2", name: "B3-C2", parent: "so-b" }, { id: "so-1", name: "B3-C1", parent: "so-b" }])));
    await page.route("**/api/scans/file*", (r) => {
      const q = new URL(r.request().url()).searchParams;
      sent.push([q.get("kind"), q.get("target"), q.get("scanned"), q.get("scan"), q.get("original"), q.get("experiment")].join(" "));
      return r.fulfill(json({ id: "c" + sent.length }));
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openNode({ id: "nat-1", type: "data_file", label: "3_20260102T030405_full.ply" }));
    await page.locator("#fileActions .btn", { hasText: "Prepare 3D view" }).waitFor();
    assert.match((await page.locator("#fileActions a.btn", { hasText: "Download" }).getAttribute("href"))!, /api\/scans\/content\?id=nat-1$/);
    await page.locator("#fileActions .btn", { hasText: "Prepare 3D view" }).click();
    prepared = true;
    await page.locator("#fileActions .btn", { hasText: "Open 3D view" }).waitFor();
    const tail = " so-b 3_20260102T030405 nat-1 exp-a";
    assert.deepEqual(sent, ["view so-1" + tail, "top so-1" + tail, "view so-2" + tail, "top so-2" + tail], "a view and a picture per plant, each naming the original");

    sent.length = 0; prepared = false;
    bytes = Buffer.from("ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nend_header\n1\n");
    await page.evaluate(() => openNode({ id: "nat-2", type: "data_file", label: "other.ply" }));
    await page.locator("#fileActions .btn", { hasText: "Prepare 3D view" }).click();
    await page.getByText("This .ply is not a PlantEye scan, so there is no 3D view of it.").waitFor();
    assert.deepEqual(sent, [], "nothing is written");
  });
});

test("e2e: an experiment with no factor charts in one click: 'Chart all objects' opens one chart of all of them, measured-once values as a line over value ranges", async () => {
  const objects = Array.from({ length: 14 }, (_, i) => ({ id: `so-s${i + 1}`, label: `seed-${i + 1}` }));
  const noFactor = { truncated: false, variables: [{ id: "var-1", label: "Length", count: 14 }], factors: [], other: objects };
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/experiment-overview*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      variable: { id: "var-1", name: "Length", unit: "mm" }, columns: [{ key: "2025-12-05", times: ["11:20"] }],
      plants: objects.map((o, i) => ({ id: o.id, values: [{ v: 1 + (i % 4), at: "11:20" }] })),
    }) }));
    await openStructuredExperiment(page, base, null, noFactor);
    await page.locator(".go-all").click();
    const grid = page.locator("#chartGrid");
    await grid.locator(".g-chart").first().waitFor();
    assert.equal(await grid.locator(".g-chart").count(), 1, "one chart for the crowd, not one per object");
    assert.match(await grid.locator(".g-chart").innerText(), /14 objects/);
    assert.match(await grid.locator(".g-chart").innerText(), /All objects/, "every object of the experiment is in it");
    assert.doesNotMatch(await grid.innerText(), /unitless/);
    assert.equal(await grid.locator(".g-plot polyline.g-mean").count(), 1, "values measured once are drawn as one line over the value ranges");
    assert.equal(await grid.locator(".g-line").count(), 0);
    assert.equal(await grid.locator(".g-opts").isVisible(), false, "overlay, % of first scan, shared y-axis and statistics mean nothing for values measured once");
  });
});

test("e2e: a variable picked with nothing to compare offers 'Chart across all objects'", async () => {
  await withServerAndBrowser(async (base, page) => {
    await routeOverview(page, []);
    await openStructuredExperiment(page, base, "variables");
    await page.locator("#variablesBody .chip", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
    await page.locator("#chartAllBtn").click();
    await page.locator("#chartGrid .g-chart").first().waitFor();
    assert.equal(await page.locator("#chartGrid .g-chart").count(), 4, "STRUCT has 4 objects, each charted (few enough to stay separate)");
    assert.equal(await page.locator("#chartGrid .g-opts").isVisible(), true, "three scans: the toggles stay");
  });
});

// ---------- the graph pane in Browse: it shows the structure layer and shares the selection with the Selection pane ----------
const GRAPH_STUB = {
  nodes: [
    { id: "t:org-a", type: "organization", label: "Org A" },
    { id: "t:org-b", type: "organization", label: "Org B" },
    { id: "t:exp-1", type: "experiment", label: "Experiment 1", count: 5 },
    { id: "t:fac-1", type: "facility", label: "Facility 1" },
    { id: "t:site-1", type: "site", label: "Site 1" },
  ],
  edges: [{ source: "t:exp-1", target: "t:org-a" }, { source: "t:fac-1", target: "t:org-a" }],
};
async function openGraph(page: import("playwright").Page, base: string, stub: any = GRAPH_STUB) {
  await page.route("**/api/graph", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(typeof stub === "function" ? stub() : stub) }));
  await page.goto(base + "/#browse");
  await idle(page);
  await page.locator("#graphButton").click();
  for (let i = 0; i < 100; i++) {
    const f = page.frames().find((x) => x.url().includes("/graph"));
    if (f && await f.evaluate(() => (window as any).__graph?.g.order > 0).catch(() => false)) {
      // wait until the nodes have stopped moving (the first layout settles), so a click aims at where a node is
      const where = () => f.evaluate(() => { const g = (window as any).__graph; return JSON.stringify(g.g.nodes().map((n: string) => { const v = g.sigma.graphToViewport(g.g.getNodeAttributes(n)); return [Math.round(v.x), Math.round(v.y)]; })); });
      let last = "", calm = 0;
      for (let k = 0; k < 60 && calm < 3; k++) { const now = await where(); calm = now === last ? calm + 1 : 0; last = now; await page.waitForTimeout(100); }
      return f;
    }
    await page.waitForTimeout(100);
  }
  throw new Error("the graph never loaded");
}
// Resolves once the graph's camera and nodes have not moved for several frames (a selection frames what it links to with a short animation).
const settled = (frame: import("playwright").Frame) => frame.evaluate(() => new Promise<void>((resolve) => {
  const G = (window as any).__graph; let last = "", calm = 0;
  const tick = () => { const c = G.sigma.getCamera().getState(), now = [c.x, c.y, c.ratio].map((v: number) => v.toFixed(4)).join() + "|" + G.g.nodes().map((n: string) => G.g.getNodeAttribute(n, "x").toFixed(3)).join(); calm = now === last ? calm + 1 : 0; last = now; calm >= 8 ? resolve() : requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}));
const nodeXY = (frame: import("playwright").Frame, id: string) => frame.evaluate((i) => { const g = (window as any).__graph; return g.sigma.graphToViewport(g.g.getNodeAttributes(i)); }, id);
// A node's place once it has stopped moving: a selection starts a camera animation a moment AFTER the nodes look still, and a click aimed before that lands on empty space.
async function stableXY(frame: import("playwright").Frame, id: string) {
  let prev = await nodeXY(frame, id);
  for (let i = 0; i < 40; i++) { await frame.waitForTimeout(120); const now = await nodeXY(frame, id); if (Math.hypot(now.x - prev.x, now.y - prev.y) < 0.5) return now; prev = now; }
  return prev;
}
// The layout is random, so a node can come to rest under the toolbar or the hint line, and a click there presses that instead. Zoomed out a little, every node is clear of both.
const clearOfBars = (frame: import("playwright").Frame) => frame.evaluate(() => (window as any).__graph.sigma.getCamera().setState({ ratio: 1.4 }));
const graphSel = (frame: import("playwright").Frame) => frame.evaluate(() => [...(window as any).__graph.sel]);
async function ctrlClick(page: import("playwright").Page, x: number, y: number) {
  await page.keyboard.down("Control"); await page.mouse.click(x, y); await page.keyboard.up("Control");
}

test("e2e: graph: a type's list in Browse switches its kind on without making a grid", async () => {
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base);
    const on = (k: string) => frame.evaluate((k) => document.querySelector('#legend [data-t="' + k + '"]')!.getAttribute("aria-pressed"), k);
    await page.evaluate(() => (window as any).navigateTo([{ id: "root", type: "category", label: "Graph" }, { id: "cat-org", type: "category", label: "Scientific Organization" }, { id: "cat-organizations", type: "category", label: "Organizations" }]));
    await frame.waitForFunction(() => document.querySelector('#legend [data-t="site"]')!.getAttribute("aria-pressed") === "false");
    assert.equal(await on("organization"), "true");
    assert.equal(await frame.evaluate(() => (window as any).__graph.cat()), null, "toggled on, no grid");
  });
});

test("e2e: graph: a grid cannot be zoomed or panned (wheel, double-click, right-drag): only a click on empty space or the breadcrumb leaves it", async () => {
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base);
    await page.locator('#graphInfo [data-t="organization"]').click({ modifiers: ["Control"] });
    await frame.waitForFunction(() => (window as any).__graph.cat()?.kind === "organization");
    await page.waitForTimeout(800); // the camera settles on the grid
    const cam = () => frame.evaluate(() => JSON.stringify((window as any).__graph.sigma.getCamera().getState()));
    const before = await cam();
    const box = (await page.locator("#graphPane").boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 600); await page.mouse.wheel(0, -1200);
    await page.mouse.dblclick(box.x + box.width - 8, box.y + 8);
    await page.mouse.down({ button: "right" }); await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 80, { steps: 5 }); await page.mouse.up({ button: "right" });
    await page.waitForTimeout(500);
    assert.equal(await cam(), before, "the camera did not move");
  });
});

test("e2e: graph: Ctrl+click on a type in the legend puts it in a grid, Ctrl+click again takes it out, and a plain click hides it", async () => {
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base);
    const cat = () => frame.evaluate(() => (window as any).__graph.cat());
    const chip = page.locator('#graphInfo [data-t="organization"]');
    await chip.waitFor();
    await chip.click({ modifiers: ["Control"] });
    await frame.waitForFunction(() => (window as any).__graph.cat()?.kind === "organization");
    assert.equal((await cat()).n, 2);
    await chip.click({ modifiers: ["Control"] });
    await frame.waitForFunction(() => (window as any).__graph.cat() === null);
    await chip.click({ modifiers: ["Control"] });
    await frame.waitForFunction(() => (window as any).__graph.cat()?.kind === "organization");
    await chip.click(); // hiding the only type of the grid leaves the grid: no empty area
    await frame.waitForFunction(() => (window as any).__graph.cat() === null && (window as any).__graph.hiddenKinds.has("organization")); // it leaves the grid first, then hides
  });
});

test("e2e: graph: Ctrl+click on All opens every type as sections of one grid, and picking a node leaves the grid for its connected view", async () => {
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base);
    const cat = () => frame.evaluate(() => (window as any).__graph.cat());
    await page.locator('#graphInfo [data-t="*"]').click({ modifiers: ["Control"] });
    await frame.waitForFunction(() => (window as any).__graph.cat()?.kinds.length === 4);
    assert.equal((await cat()).n, 5);
    await frame.evaluate(() => (window as any).__graph.select("t:org-a", false));
    await frame.waitForFunction(() => (window as any).__graph.sel.size === 1);
    await frame.waitForFunction(() => (window as any).__graph.cat() === null);
  });
});

test("e2e: graph: back from the connected view the whole graph is fitted again, and Fit in a grid fits the grid", async () => {
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base);
    const camera = () => frame.evaluate(() => { const c = (window as any).__graph.sigma.getCamera().getState(); return { x: c.x, y: c.y, ratio: c.ratio }; });
    await page.locator('#graphInfo [data-t="organization"]').click({ modifiers: ["Control"] });
    await frame.waitForFunction(() => (window as any).__graph.cat()?.kind === "organization");
    await page.waitForTimeout(900);
    const grid = await camera();
    await frame.evaluate(() => (document.getElementById("fit") as HTMLElement).click());
    await page.waitForTimeout(700);
    assert.ok(Math.abs((await camera()).ratio - grid.ratio) < grid.ratio * .05, "Fit in a grid keeps the grid fitted");
    await frame.evaluate(() => (window as any).__graph.select("t:org-a", false)); // leaves the grid, zooms to the selection
    await frame.waitForFunction(() => (window as any).__graph.cat() === null);
    await page.waitForTimeout(900);
    await frame.evaluate(() => (window as any).__graph.setSelection([], "replace"));
    await frame.waitForFunction(() => { const c = (window as any).__graph.sigma.getCamera().getState(); return Math.abs(c.ratio - 1) < .01 && Math.abs(c.x - .5) < .01 && Math.abs(c.y - .5) < .01; });
  });
});

test("e2e: graph: Ctrl+click on a legend chip keeps the selection, in the portal too, and filters what is shown", async () => {
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base);
    await frame.evaluate(() => (window as any).__graph.select("t:site-1", false));
    await page.locator(".sel-label", { hasText: "Site 1" }).waitFor();
    await page.locator('#graphInfo [data-t="organization"]').click({ modifiers: ["Control"] });
    await frame.waitForFunction(() => (window as any).__graph.hiddenKinds && document.querySelector('#legend .chip.sel[data-t="organization"]'));
    assert.equal(await frame.evaluate(() => (window as any).__graph.cat()), null, "with a selection the chip filters, it does not open a grid");
    assert.deepEqual(await graphSel(frame), ["t:site-1"], "the selection is kept");
    assert.equal(await page.locator(".sel-label", { hasText: "Site 1" }).count(), 1, "and so is it in the Selection pane");
  });
});

test("e2e: graph: the connected view brings the selection and what it links to into frame, and clearing puts every node back", async () => {
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base);
    const places = () => frame.evaluate(() => { const G = (window as any).__graph, o: any = {}; G.g.forEachNode((id: string, a: any) => o[id] = [a.x, a.y]); return o; });
    const litInFrame = () => frame.evaluate(() => { const G = (window as any).__graph, lit = G.lit(); if (!lit) return false; let ok = true; lit.forEach((id: string) => { const v = G.sigma.graphToViewport(G.g.getNodeAttributes(id)); if (!(v.x >= 0 && v.x <= innerWidth && v.y >= 0 && v.y <= innerHeight)) ok = false; }); return ok; });
    const home = await places();
    await frame.evaluate(() => (window as any).__graph.select("t:org-a", false));
    await settled(frame);
    assert.equal(await litInFrame(), true, "the selected node and what it links to are in frame");
    await frame.evaluate(() => (window as any).__graph.setSelection([], "replace"));
    await frame.waitForFunction((h: any) => { const G = (window as any).__graph; let ok = true; G.g.forEachNode((id: string, a: any) => { if (Math.hypot(a.x - h[id][0], a.y - h[id][1]) > 1e-3) ok = false; }); return ok; }, home, { timeout: 8000 });
  });
});

test("e2e: graph: a search result picked in Browse is brought into view in the graph, even when the graph was looking elsewhere", async () => {
  await withServerAndBrowser(async (base, page) => {
    await stubSearch(page, () => [{ type: "experiment", total: 1, items: [{ id: "t:exp-1", type: "experiment", label: "Experiment 1" }] }]);
    const frame = await openGraph(page, base);
    // look somewhere else: zoomed far in on another node, so t:exp-1 is out of sight
    await frame.evaluate(() => { const G = (window as any).__graph, f = G.sigma.viewportToFramedGraph(G.sigma.graphToViewport(G.g.getNodeAttributes("t:site-1"))); G.sigma.getCamera().setState({ x: f.x, y: f.y, ratio: 0.05 }); });
    await settled(frame);
    const inFrame = () => frame.evaluate(() => { const G = (window as any).__graph, v = G.sigma.graphToViewport(G.g.getNodeAttributes("t:exp-1")); return v.x >= 0 && v.x <= innerWidth && v.y >= 0 && v.y <= innerHeight; });
    assert.equal(await inFrame(), false, "the graph is not showing it");
    await typeSearch(page, "exp");
    await page.locator("#rowlist .row", { hasText: "Experiment 1" }).click();
    await idle(page);
    await settled(frame);
    assert.equal(await inFrame(), true, "picking the result brings it into view");
  });
});

test("e2e: graph: hiding a type takes its nodes out of the selection, here and in the portal", async () => {
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base);
    await frame.evaluate(() => (window as any).__graph.select("t:org-a", false));
    await page.locator(".sel-label", { hasText: "Org A" }).waitFor();
    await page.locator('#graphInfo [data-t="organization"]').click();
    await page.locator(".sel-label", { hasText: "Org A" }).waitFor({ state: "detached" });
    assert.equal(await frame.evaluate(() => (window as any).__graph.sel.size), 0);
  });
});

test("e2e: graph: a big graph with clear groups is clustered by default, a random one of the same size is plain, and the Clusters switch overrides either", async () => {
  const lcg = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const nodes: any[] = [], clear: any[] = [], random: any[] = [];
  for (let i = 0; i < 205; i++) nodes.push({ id: "n" + i, type: i % 41 === 0 ? "organization" : "device", label: "N " + i });
  for (let i = 0; i < 205; i++) if (i % 41) clear.push({ source: "n" + i, target: "n" + Math.floor(i / 41) * 41 }); // five stars
  for (let k = 0; k < 4; k++) clear.push({ source: "n" + (k * 41 + 1), target: "n" + ((k + 1) * 41 + 2) }); // a few links between them
  const r = lcg(3); while (random.length < 205) { const a = Math.floor(r() * 205), b = Math.floor(r() * 205); if (a !== b) random.push({ source: "n" + a, target: "n" + b }); }
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base, { nodes, edges: clear });
    assert.equal((await frame.evaluate(() => (window as any).__graph.mode())).clustered, true, "five clear groups: clustered");
    assert.equal(await frame.evaluate(() => (document.getElementById("compact") as HTMLInputElement).checked), true);
    await frame.evaluate(() => (document.getElementById("compact") as HTMLElement).click());
    await frame.waitForFunction(() => !(window as any).__graph.mode().clustered);
    assert.equal(await frame.evaluate(() => (document.getElementById("compact") as HTMLInputElement).checked), false, "switched to plain");
  });
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base, { nodes, edges: random });
    assert.equal((await frame.evaluate(() => (window as any).__graph.mode())).clustered, false, "random links: plain");
  });
});

test("e2e: graph: Ctrl+click on a node puts it in the Selection pane, and removing it there clears it in the graph", async () => {
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base);
    await clearOfBars(frame);
    const box = (await page.locator("#graphPane iframe").boundingBox())!, v = await stableXY(frame, "t:org-a");
    await ctrlClick(page, box.x + v.x, box.y + v.y);
    await page.locator(".sel-label", { hasText: "Org A" }).waitFor();
    assert.deepEqual(await graphSel(frame), ["t:org-a"]);
    await page.locator(".sel-remove").first().click();
    await frame.waitForFunction(() => (window as any).__graph.sel.size === 0);
  });
});

test("e2e: graph in Browse: every legend change is a history step, and Back restores the legend state inside the iframe", async () => {
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base);
    const hidden = () => frame.evaluate(() => [...(window as any).__graph.hiddenKinds].sort().join());
    const start = await hidden(), steps0 = await page.evaluate(() => history.length);
    await page.locator('button[data-t="site"]').first().click(); await settled(frame);
    const one = await hidden(); assert.notEqual(one, start, "the click hid the type");
    await page.locator('button[data-t="facility"]').first().click({ button: "right" }); await settled(frame);
    const two = await hidden(); assert.notEqual(two, one);
    assert.equal(await page.evaluate(() => history.length), steps0 + 2, "each legend change added one history step");
    await page.evaluate(() => history.back()); await page.waitForFunction(() => true); await frame.waitForFunction((want) => [...(window as any).__graph.hiddenKinds].sort().join() === want, one);
    await page.evaluate(() => history.back()); await frame.waitForFunction((want) => [...(window as any).__graph.hiddenKinds].sort().join() === want, start);
    await page.evaluate(() => history.forward()); await frame.waitForFunction((want) => [...(window as any).__graph.hiddenKinds].sort().join() === want, one);
  });
});

test("e2e: graph: a plain click opens the resource and leaves the selection alone; a click on empty space clears the selection", async () => {
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base);
    await clearOfBars(frame);
    await page.evaluate(() => { (window as any).__opened = []; (window as any).openRelatedNode = (item: any) => (window as any).__opened.push(item.id); });
    const box = (await page.locator("#graphPane iframe").boundingBox())!;
    let v = await stableXY(frame, "t:org-a");
    await ctrlClick(page, box.x + v.x, box.y + v.y);
    await frame.waitForFunction(() => (window as any).__graph.sel.size === 1);
    await settled(frame);
    await page.waitForTimeout(350); // the ctrl-click above and this click are under 300 ms apart when everything is fast: Sigma then drops this one as the second click of a double click
    v = await stableXY(frame, "t:exp-1");
    await page.mouse.click(box.x + v.x, box.y + v.y);
    await page.waitForFunction(() => (window as any).__opened.length === 1);
    assert.deepEqual(await page.evaluate(() => (window as any).__opened), ["t:exp-1"], "the experiment was opened");
    assert.deepEqual(await graphSel(frame), ["t:org-a"], "opening does not change the selection");
    assert.equal(await page.locator("#graphPane").isVisible(), false, "the window gets out of the way of the page");
    await page.locator("#graphButton").click();
    await page.waitForTimeout(350); // Sigma reads two clicks less than 300 ms apart as a double click and drops the second as a click
    await page.mouse.click(box.x + box.width - 20, box.y + box.height - 20); // empty space
    await frame.waitForFunction(() => (window as any).__graph.sel.size === 0);
    await page.waitForFunction(() => selection.size === 0);
  });
});

test("e2e: graph: what is selected in Browse is shown selected in the graph; things the graph does not draw are left alone", async () => {
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base);
    await page.evaluate(() => {
      selection.set("t:org-b", { id: "t:org-b", type: "organization", label: "Org B" });
      selection.set("gm-1", { id: "gm-1", type: "provenance", label: "A provenance" });
      refreshLeftPane(); renderActionbar();
    });
    await frame.waitForFunction(() => [...(window as any).__graph.sel].join() === "t:org-b");
    // picking in the graph replaces only the graph's kinds: the provenance stays selected (the connected view has moved Site 1 out of frame, so it is added through the graph's own call)
    await frame.evaluate(() => (window as any).__graph.select("t:site-1", true));
    await page.waitForFunction(() => selection.has("t:site-1"));
    assert.deepEqual(await page.evaluate(() => [...selection.keys()].sort()), ["gm-1", "t:org-b", "t:site-1"]);
  });
});

test("e2e: graph: two organizations can be linked (parent and child), two experiments cannot; the reason is shown in the Selection pane", async () => {
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base, { nodes: [...GRAPH_STUB.nodes, { id: "t:exp-2", type: "experiment", label: "Experiment 2", count: 0 }], edges: GRAPH_STUB.edges });
    await page.evaluate(() => { selection.set("t:org-a", { id: "t:org-a", type: "organization", label: "Org A" }); selection.set("t:org-b", { id: "t:org-b", type: "organization", label: "Org B" }); refreshLeftPane(); });
    await page.locator("#graphInfo .verdict.ok").waitFor();
    assert.match((await page.locator("#graphInfo .verdict").textContent()) ?? "", /parent and child/);
    await page.evaluate(() => { selection.clear(); selection.set("t:exp-1", { id: "t:exp-1", type: "experiment", label: "Experiment 1" }); selection.set("t:exp-2", { id: "t:exp-2", type: "experiment", label: "Experiment 2" }); refreshLeftPane(); });
    await page.locator("#graphInfo .verdict.no").waitFor();
    assert.match((await page.locator("#graphInfo .verdict").textContent()) ?? "", /be linked/);
    // both experiments are the ones blocking the link, so both are drawn red (as a species picked with an experiment is)
    await frame.waitForFunction(() => { const G = (window as any).__graph; return G.linkVerdict(G.selItems()).bad?.length === 2; });
  });
});

test("e2e: graph: after the portal unlinks something, the graph drops that link", async () => {
  await withServerAndBrowser(async (base, page) => {
    let unlinked = false;
    const frame = await openGraph(page, base, () => ({ nodes: GRAPH_STUB.nodes, edges: unlinked ? GRAPH_STUB.edges.slice(1) : GRAPH_STUB.edges }));
    const hasEdge = () => frame.evaluate(() => (window as any).__graph.g.hasEdge("t:exp-1", "t:org-a") || (window as any).__graph.g.hasEdge("t:org-a", "t:exp-1"));
    assert.equal(await hasEdge(), true);
    await page.route("**/api/unlink", (r) => {
      const b = JSON.parse(r.request().postData() || "{}");
      if (b.confirm) unlinked = true;
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(b.confirm ? { removed: ["x"], touched: ["t:exp-1", "t:org-a"] } : { links: ["Experiment 1 is in Org A"] }) });
    });
    await page.evaluate(() => { selection.set("t:exp-1", { id: "t:exp-1", type: "experiment", label: "Experiment 1" }); selection.set("t:org-a", { id: "t:org-a", type: "organization", label: "Org A" }); refreshLeftPane(); renderActionbar(); });
    await page.locator("#unlinkSelectionBtn").click();
    await page.locator("dialog.create-dialog").getByRole("button", { name: "Remove link" }).click();
    await frame.waitForFunction(() => !(window as any).__graph.g.hasEdge("t:exp-1", "t:org-a") && !(window as any).__graph.g.hasEdge("t:org-a", "t:exp-1"));
  });
});

test("e2e: graph: deleting a resource takes its node out of the graph (an unlinked one too), without a page refresh", async () => {
  await withServerAndBrowser(async (base, page) => {
    let gone = false;
    const stub = () => ({ nodes: GRAPH_STUB.nodes.filter((n) => !(gone && n.id === "t:site-1")), edges: GRAPH_STUB.edges });
    const frame = await openGraph(page, base, stub);
    assert.equal(await frame.evaluate(() => (window as any).__graph.g.hasNode("t:site-1")), true);
    await page.route("**/api/node?**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
    gone = true;
    await page.evaluate(() => fetch("api/node?type=site&id=t:site-1", { method: "DELETE" }));
    for (let i = 0; i < 60; i++) {
      const f = page.frames().find((x) => x.url().includes("/graph"));
      if (f && await f.evaluate(() => (window as any).__graph?.g.order > 0 && !(window as any).__graph.g.hasNode("t:site-1")).catch(() => false)) return;
      await page.waitForTimeout(100);
    }
    assert.fail("the deleted node is still drawn");
  });
});

test("e2e: an object in several experiments is a list of rows with the picked one's box under it; each box is read when picked; a long list keeps its height and gains a find box and a count; one experiment shows its box directly", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const reads: string[] = [];
    let experiments = 150;
    const groups = (i: number) => [{ label: "Germplasm", field: "hasGermplasm", type: "germplasm", items: [{ id: `g-${i}`, label: `Variety ${i}`, type: "germplasm" }] }];
    await page.route("**/api/node-detail/boxes*", (r) => {
      const item = new URL(r.request().url()).searchParams.get("item")!;
      reads.push(item);
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ groups: groups(Number(item.replace("exp-", ""))) }) });
    });
    await page.route("**/api/node-detail*", (r) => {
      if (r.request().url().includes("/boxes")) return r.fallback();
      const items = Array.from({ length: experiments }, (_, i) => ({ id: `exp-${i}`, label: `Trial ${i}`, type: "experiment", name: `P${i}`, ...(i === 0 || experiments === 1 ? { groups: groups(i) } : {}) }));
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: "so-1", actions: [], relations: [{ label: "In experiments", field: "experiment", ...(experiments > 1 ? { lazyBoxes: true } : {}), items }] }) });
    });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openNode({ id: "so-1", type: "scientific_object", label: "P1" }));
    await idle(page);
    assert.equal(await page.locator("#detailBody .box-row").count(), 150);
    assert.deepEqual(reads, [], "the first box came with the page; nothing else was read");
    assert.equal(await page.locator("#detailBody .item-box").count(), 1, "one box under the list");
    const list = page.locator("#detailBody .box-list");
    assert.ok((await list.boundingBox())!.height <= 6 * 36 + 4, "the list keeps a fixed height");
    assert.match(await page.locator(".box-count").innerText(), /150 of 150/);

    await page.locator(".box-row", { hasText: "Trial 42" }).scrollIntoViewIfNeeded();
    await page.locator(".box-row", { hasText: "Trial 42" }).click();
    await page.locator('.item-box[data-box="exp-42"] .item-box-rows').waitFor();
    assert.deepEqual(reads, ["exp-42"], "only the picked experiment was read");
    assert.match(await page.locator(".item-box").innerText(), /Trial 42[\s\S]*Variety 42/);

    await page.locator(".box-filter").fill("trial 14");
    assert.match(await page.locator(".box-count").innerText(), /^11 of 150$/, "Trial 14 and Trial 140 to 149");
    assert.equal(await page.locator(".box-row:not([hidden])").count(), 11);
    await page.locator(".box-row:not([hidden])", { hasText: "Trial 140" }).click();
    await page.locator('.item-box[data-box="exp-140"] .item-box-rows').waitFor();
    assert.equal(await page.locator(".box-filter").inputValue(), "trial 14", "picking a row keeps the filter");
    assert.equal(await page.locator(".box-row:not([hidden])").count(), 11);

    experiments = 3;
    await page.evaluate(() => { delete NODE_DETAIL["so-1"]; return openNode({ id: "so-1", type: "scientific_object", label: "P1" }); });
    await idle(page);
    assert.equal(await page.locator("#detailBody .box-row").count(), 3);
    assert.equal(await page.locator(".box-filter").count(), 0, "a few experiments: plain rows, no find box");
    assert.equal(await page.locator(".box-count").count(), 0);

    experiments = 1;
    await page.evaluate(() => { delete NODE_DETAIL["so-1"]; return openNode({ id: "so-1", type: "scientific_object", label: "P1" }); });
    await idle(page);
    assert.equal(await page.locator("#detailBody .box-row").count(), 0, "one experiment: no list");
    assert.equal(await page.locator("#detailBody .item-box").count(), 1);
  });
});

test("e2e: Variables is one place in Browse with PHIS's own tabs under it (variables, entities, characteristics, methods, units, groups), and the breadcrumb says which", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Information");
    assert.equal(await page.locator("#rowlist .row-label", { hasText: "Entities" }).count(), 0, "the parts are not loose in Scientific Information any more");
    await openRow(page, "Variables");
    assert.deepEqual(await page.locator("#rowlist .row .row-label").allInnerTexts(), ["Variables", "Entities", "Entities of interest", "Characteristics", "Methods", "Units", "Variable groups"]);
    await openRow(page, "Units");
    assert.equal(await page.locator("#crumbs").innerText().then((t) => t.replace(/\s+/g, " ")), "Graph › Scientific Information › Variables › Units");
  });
});

test("e2e: two devices can be linked as a camera and its lens (the page leaves telling them apart to the server); three or one cannot", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    const plan = (n: number) => page.evaluate((count) => {
      selection.clear();
      for (let i = 0; i < count; i++) selection.set(`dev-${i}`, { id: `dev-${i}`, type: "device", label: `Device ${i}` });
      return linkPlan();
    }, n);
    assert.deepEqual(await plan(2), { kind: "link", label: "Link the lens to its camera" });
    assert.equal((await plan(3)).kind, "none");
    assert.match((await plan(3)).why, /camera and its lens/);
  });
});

test("e2e: raw 3D scans: the upload shows which plant gets which picture and sends the original plus a view and a picture per plant; a plant's page shows its scans in 3D", async () => {
  const { createHash } = await import("node:crypto");
  const { ply, tarGz } = await import("./fixtures/scan-fixtures.ts");
  const point = (y: number, unit: number) => ({ x: y % 3, y, z: y % 5, unit });
  const scan = ply([point(0, 6), point(1, 6), point(50, 7), point(51, 7)]);
  const archive = tarGz({
    "scans/3_20260102T030405_full.ply": scan,
    "scans/sha256.txt": new TextEncoder().encode(createHash("sha256").update(scan).digest("hex") + "  3_20260102T030405_full.ply\n"),
  });
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    await page.route("**/api/experiments", (r) => r.fulfill(json([{ id: "exp-a", type: "experiment", label: "Trial A" }])));
    await page.route("**/api/scans/targets*", (r) => r.fulfill(json([
      { id: "so-b", name: "Block 3", parent: null }, { id: "so-2", name: "B3-C2", parent: "so-b" }, { id: "so-1", name: "B3-C1", parent: "so-b" },
    ])));
    const sent: string[] = [];
    await page.route("**/api/scans/file*", (r) => {
      const q = new URL(r.request().url()).searchParams;
      sent.push(q.get("kind") + " " + q.get("target") + " " + q.get("date"));
      return r.fulfill(json({ id: "f" + sent.length }));
    });
    await page.goto(base + "/#import");
    await idle(page);
    await page.setInputFiles("#importFile", { name: "scans.tar.gz", mimeType: "application/gzip", buffer: Buffer.from(archive) });
    await page.selectOption("#scanExperiment", "exp-a");
    await page.locator("#scanGo").waitFor();
    assert.deepEqual(await page.locator(".scan-thumbs figcaption").allInnerTexts(), ["B3-C1", "B3-C2"]);
    await page.click("#scanGo");
    await page.locator("#importStep", { hasText: "Done. 1 scan uploaded." }).waitFor();
    const at = " 2026-01-02T03:04:05Z";
    assert.deepEqual(sent, ["original so-b", "view so-1", "top so-1", "view so-2", "top so-2"].map((s) => s + at));

    const box = (id: string, label: string) => ({ id, type: "experiment", label, name: "B3-C1", groups: [] });
    await page.route("**/api/node-detail*", (r) => r.fulfill(json({ uri: "so-1", actions: [], relations: [{ label: "In experiments", field: "experiment", items: [box("exp-a", "Trial A"), box("exp-b", "Trial B")] }] })));
    await page.route("**/api/photos?**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ photos: r.request().url().includes("experiment=exp-a") ? [{ id: "ph1", name: "0_0.jpg", date: "2026-01-02T00:00:00Z", view: "RGB" }] : [] }) }));
    await page.route("**/api/scans?object=*", (r) => r.fulfill(json({ scans: new URL(r.request().url()).searchParams.get("experiment") !== "exp-a" ? []
      : [1, 2].map((d) => ({ scan: "3_" + d, date: "2026-01-0" + d + "T10:00:00Z", experiment: "exp-a", scanned: "so-b", view: "v" + d, original: "o" + d })) })));
    await page.route("**/api/scans/content*", (r) => r.fulfill({ status: 200, contentType: "application/octet-stream", body: Buffer.alloc(new URL(r.request().url()).searchParams.get("id") === "v2" ? 32 : 16) }));
    await page.evaluate(() => { location.hash = "#browse"; });
    await page.evaluate(() => openNode({ id: "so-1", type: "scientific_object", label: "B3-C1" }));
    await page.locator("#scanBox .scan-label", { hasText: "2 points" }).waitFor();
    assert.equal(await page.locator("#scanBox canvas").count(), 1);
    assert.match((await page.locator(".scan-download").getAttribute("href"))!, /id=o2$/);
    assert.deepEqual(await page.locator("#scanBox .scan-day").allInnerTexts(), ["1 Jan", "2 Jan"], "one button per scan date");
    assert.equal(await page.locator("#scanBox .scan-remove").count(), 0, "removing scans is the selection's job, not a page's");
    await page.locator("[data-photo-exp] figcaption", { hasText: "RGB · 0_0.jpg" }).waitFor();
    await page.locator("#scanBox .scan-day", { hasText: "1 Jan" }).click();
    await page.locator("#scanBox .scan-label", { hasText: "1 points" }).waitFor();
    await page.locator("#scanBox canvas").scrollIntoViewIfNeeded();
    const canvas = (await page.locator("#scanBox canvas").boundingBox())!;
    await page.mouse.move(canvas.x + 20, canvas.y + 20);
    await page.mouse.down();
    await page.mouse.move(canvas.x + 120, canvas.y + 90, { steps: 5 });
    assert.equal(await page.evaluate(() => document.body.style.userSelect), "", "dragging the view turns it; the page's rectangle select stays out");
    await page.mouse.up();
    assert.equal(await page.locator("#scanBox").getAttribute("data-background"), "page", "the page's own background unless chosen");
    await page.locator('#scanBox .scan-bg[data-bg="black"]').click();
    assert.equal(await page.locator("#scanBox").getAttribute("data-background"), "black");
    assert.deepEqual(await page.locator("#scanBox").evaluate((b) => [".scan-stage", ".scan-canvas"].map((s) => getComputedStyle(b.querySelector(s)!).backgroundColor)), ["rgb(20, 20, 20)", "rgba(0, 0, 0, 0)"], "behind the canvas, not on it");
    await page.locator("#scanBox .scan-full").click();
    await page.waitForFunction(() => document.fullscreenElement?.id === "scanBox");
    await page.waitForFunction(() => { const r = document.querySelector("#scanBox canvas")!.getBoundingClientRect(); return r.width === innerWidth && r.height === innerHeight; });
    await page.locator("#scanBox .scan-day").first().click(); // date and NDVI work in full screen
    await page.locator("#scanBox .scan-ndvi").check();
    assert.equal(await page.locator("#scanBox .scan-day").first().getAttribute("aria-pressed"), "true");
    await page.locator("#scanBox .scan-full").click();
    await page.waitForFunction(() => !document.fullscreenElement);
    await page.locator(".box-row", { hasText: "Trial B" }).click();
    await idle(page);
    assert.equal(await page.locator("#scanBox").count(), 0, "scans show only under the experiment they were uploaded to");
    // from Trial A's page to the object: Trial A is picked, whatever was picked there before
    await page.evaluate(() => { (0, eval)('path = [path[0], { id: "exp-a", type: "experiment", label: "Trial A" }]'); (0, eval)('openRelatedNode({ id: "so-1", type: "scientific_object", label: "B3-C1" })'); });
    await idle(page);
    assert.match(await page.locator('.box-row[aria-selected="true"]').innerText(), /Trial A/);
  });
});

test("e2e: one drop of the instrument's ZIP: the review shows its 3D scans, the server gets only the sheet, and after the import the scans upload to the new plants by themselves", async () => {
  const { ply, tarGz, zip } = await import("./fixtures/scan-fixtures.ts");
  const point = (y: number, unit: number) => ({ x: y % 3, y, z: y % 5, unit });
  const archive = tarGz({ "scans/3_20260102T030405_full.ply": ply([point(0, 6), point(1, 6), point(50, 7), point(51, 7)]) });
  const sheet = new TextEncoder().encode("unit,timestamp\n3:1:1,2026-01-02 04:04:05\n");
  const upload = Buffer.from(zip({ "t/PLY_Files/3D.tar.gz": archive, "t/Sheets/sheet.csv": sheet }));
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const bodies: Buffer[] = [], sent: string[] = [];
    await page.route("**/api/import/plan", (r) => { bodies.push(r.request().postDataBuffer()!); return r.fulfill(json({
      instrument: "TraitFinder (HortControl export)", experiment: { name: "UiT trial", startDate: "2025-11-25", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: [], missing: [], parts: [] }, objects: { count: 3, kinds: [{ type: "plot", count: 1 }], sample: [] },
      original: { experiment: { name: "UiT trial", startDate: "2025-11-25" }, germplasm: [], factors: [], variables: [] }, edits: {}, warnings: [],
    })); });
    await page.route("**/api/import/run*", (r) => r.fulfill({ status: 200, contentType: "application/x-ndjson",
      body: JSON.stringify({ result: { experiment: { id: "exp-new", type: "experiment", label: "UiT trial" }, created: { objects: 3, factors: 0, germplasm: 0 } } }) + "\n" }));
    await page.route("**/api/scans/targets*", (r) => r.fulfill(json([
      { id: "so-b", name: "Block 3", parent: null }, { id: "so-1", name: "B3-C1", parent: "so-b" }, { id: "so-2", name: "B3-C2", parent: "so-b" },
    ])));
    await page.route("**/api/scans/file*", (r) => {
      const q = new URL(r.request().url()).searchParams;
      sent.push(`${q.get("experiment")} ${q.get("kind")} ${q.get("target")}`);
      return r.fulfill(json({ id: "f" + sent.length }));
    });
    await page.goto(base + "/#import");
    await idle(page);
    await page.setInputFiles("#importFile", { name: "export.zip", mimeType: "application/zip", buffer: upload });
    await page.locator("#importRunBtn").waitFor();
    await tab(page, "scans");
    await page.locator("#scanList").waitFor();
    assert.equal(await page.locator("#importScans canvas").count(), 0, "no 3D viewer in the review itself");
    await page.locator("#scanList").click();
    const scansWin = page.locator("dialog.inspect-window");
    await scansWin.locator("figure").first().waitFor();
    assert.equal(await scansWin.locator("figure").count(), 1, "one scan, listed once");
    await scansWin.locator("figure").first().click();
    await page.locator(".scan-fs canvas").waitFor(); // the viewer exists only in full screen
    await page.locator(".scan-fs .scan-fs-close").click();
    await page.locator(".scan-fs").waitFor({ state: "detached" });
    await scansWin.locator("#scClose").click();
    assert.ok(bodies[0].includes("sheet.csv") && !bodies[0].includes("3D.tar.gz"), "only the sheet goes to the server");
    assert.equal(sent.length, 0, "nothing is stored before the import");
    assert.equal(await page.locator("#importScans ~ #importFooter").count(), 1, "the scans are seen before the button that confirms");
    await page.click("#importRunBtn");
    await page.locator("#importFooter", { hasText: "3D scans: Done. 1 scan uploaded." }).waitFor();
    assert.equal(await page.locator("#importOpenBtn").count(), 1, "one summary for the whole import");
    assert.deepEqual(sent, ["original so-b", "view so-1", "top so-1", "view so-2", "top so-2"].map((s) => "exp-new " + s));
  });
});

test("e2e: levels of a shared factor that no plant here uses fold into one line; a factor with no plants yet shows all its levels", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base);
    await idle(page);
    const render = (used: boolean) => page.evaluate((used) => {
      (0, eval)('plantsView["x"] = { by: "f", q: "" }');
      const st = { factors: [{ id: "f", label: "Treatment", unset: [], levels: [
        { id: "a", label: "Treatment: 15C", plants: used ? [{ id: "p", label: "P1" }] : [] }, { id: "b", label: "Treatment: water", plants: [] }, { id: "c", label: "Treatment: cyano", plants: [] }] }], other: [] };
      const at = document.createElement("div");
      at.innerHTML = (window as any).plantsBodyHtml("x", st);
      return { open: at.querySelectorAll(".hx-fac > .hx-levels > .hx-level").length, folded: at.querySelectorAll(".hx-unused .hx-level").length, line: at.querySelector(".hx-unused summary")?.textContent ?? "" };
    }, used);
    assert.deepEqual(await render(true), { open: 1, folded: 2, line: "2 levels of this factor no plant here uses" });
    assert.deepEqual(await render(false), { open: 3, folded: 0, line: "" });
  });
});

test("e2e: Browse: an opened item with nothing under it gives the list's column to its detail; a category and a search keep it", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto(base + "/#browse");
    await idle(page);
    const widths = () => page.evaluate(() => ["#explorerPane", "#detailPane"].map((s) => Math.round(document.querySelector(s)!.getBoundingClientRect().width)));
    const [list, detail] = await widths();
    assert.ok(list > 0 && detail > 0, "the list shows at the top of the menu");
    await page.evaluate(() => (0, eval)('openRelatedNode({ id: "nothing-under-it", type: "scientific_object", label: "B3-C1" })'));
    await idle(page);
    const [gone, wide] = await widths();
    assert.deepEqual([gone, wide > detail + list - 5], [0, true]);
    await typeSearch(page, "zzz");
    assert.ok((await widths())[0] > 0, "search results need the list");
  });
});

test("e2e: Browse: the selection has a button that appears with a selection, a window that opens from it, and \"+ New\" sits above a category's list", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.addInitScript(() => localStorage.setItem("selOpen", "0"));
    await page.goto(base + "/#browse");
    await idle(page);
    const shown = () => Promise.all(["#selButton", "#selectionPane"].map((s) => page.locator(s).isVisible()));
    assert.deepEqual(await shown(), [false, false]);
    await page.evaluate(() => (0, eval)('selection.set("so-1", { id: "so-1", type: "scientific_object", label: "B3-C1" }); renderSelectionList(); renderActionbar()'));
    assert.deepEqual(await shown(), [true, false], "closed until asked for");
    assert.equal(await page.locator("#selButton").innerText(), "1 selected");
    await page.locator("#selButton").click();
    assert.deepEqual(await shown(), [true, true]);
    await page.evaluate(() => (0, eval)('selection.clear(); renderSelectionList(); path = [path[0], { id: "cat-experiments", type: "category", label: "Experiments" }]; refreshLeftPane(); renderActionbar()'));
    assert.deepEqual(await shown(), [false, false]);
    assert.equal(await page.locator("#explorerPane > #actionbar #newStandaloneBtn").isVisible(), true);
  });
});

test("e2e: Browse: a long list makes the page longer instead of getting its own scroll bar", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => (0, eval)('CATEGORY_ITEMS["cat-experiments"] = Array.from({ length: 80 }, (_, i) => ({ id: "e" + i, type: "experiment", label: "Trial " + i })); path = [path[0], { id: "cat-experiments", type: "category", label: "Experiments" }]; refreshLeftPane()'));
    const m = await page.evaluate(() => ({ list: document.querySelector("#rowlist")!.scrollHeight - document.querySelector("#rowlist")!.clientHeight, page: document.documentElement.scrollHeight }));
    assert.equal(m.list, 0, "the list shows all its rows");
    assert.ok(m.page > 2000, "and the page scrolls");
  });
});

test("e2e: a distribution's ranges are one line (its average) that opens into the ranges; a range gives its large chart; numbers stand in the columns", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.setViewportSize({ width: 1280, height: 700 });
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      uri: "so-1", actions: [], relations: [{ label: "In experiments", field: "experiment", items: [{ id: "exp-a", type: "experiment", label: "Trial A", name: "P1", groups: [] }] }],
    }) }));
    const values = (a: number, b: number) => [{ v: a, at: "10:00" }, { v: b, at: "10:00" }];
    await page.route("**/api/measurements*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      columns: [{ key: "2026-01-01", times: [] }, { key: "2026-01-02", times: [] }],
      variables: [{ id: "h", name: "Height", unit: "mm", values: values(1466.2, 20) }, { id: "avg", name: "NDVI Average", unit: "", values: values(0.7, 0.64) },
        { id: "lo", name: "NDVI [0:0.5]", unit: "%", values: values(12.3, 20) }, { id: "hi", name: "NDVI [0.5:1]", unit: "%", values: values(87.7, 80) }],
      distributions: [{ id: "g", label: "NDVI distribution", bins: [{ id: "lo", label: "0 to 0.5", lo: 0, hi: 0.5 }, { id: "hi", label: "0.5 to 1", lo: 0.5, hi: 1 }] }],
    }) }));
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => openNode({ id: "so-1", type: "scientific_object", label: "P1" }));
    await idle(page);
    assert.equal(await page.locator(".meas-list").count(), 0, "a prompt until variables are chosen or all are asked for");
    if (process.env.MEAS_SHOT) await page.screenshot({ path: process.env.MEAS_SHOT.replace(".png", "-empty.png") });
    await page.locator(".meas-all").click();
    assert.deepEqual(await page.locator(".meas-list .meas-name:visible").allInnerTexts(), ["Heightmm", "NDVI average"], "the average is part of its distribution's line, and the ranges are folded");
    assert.doesNotMatch(await page.locator(".meas-list > .meas-row").innerText(), /1,466/, "trend lines unless numbers are asked for");
    await page.locator(".meas-switch").click();
    assert.match(await page.locator(".meas-list > .meas-row").innerText(), /1,466/);
    assert.equal(await page.locator(".meas-list polyline").count(), 0, "numbers instead of lines, not both");
    await page.locator(".meas-fold").click();
    assert.deepEqual(await page.locator(".meas-range .meas-link").allInnerTexts(), ["0.5 to 1", "0 to 0.5"], "highest range on top");
    assert.match(await page.locator(".meas-range").first().innerText(), /87.7[\s\S]*80.0/);
    await page.locator(".meas-heat").first().click();
    assert.match(await page.locator("dialog.meas-dialog").innerText(), /NDVI \[0.5:1\]/);
    await page.keyboard.press("Escape");
    await page.locator(".meas-choose").click();
    const dlg = page.locator("dialog.var-picker");
    if (process.env.MEAS_SHOT) await page.screenshot({ path: process.env.MEAS_SHOT.replace(".png", "-picker.png") });
    assert.equal(await dlg.locator(".vp-item").count(), 2, "Height and the NDVI distribution: a distribution's ranges and average are not separate choices");
    await dlg.locator(".vp-item", { hasText: "Height" }).click();
    assert.equal(await dlg.locator(".vp-head", { hasText: "Chosen (1)" }).count(), 1);
    await page.keyboard.press("Escape");
    await dlg.waitFor({ state: "detached" });
    assert.deepEqual(await page.locator(".meas-list .meas-name:visible").allInnerTexts(), ["Heightmm"], "only the chosen one");
    await page.reload();
    await idle(page);
    await page.evaluate(() => openNode({ id: "so-1", type: "scientific_object", label: "P1" }));
    await idle(page);
    assert.deepEqual(await page.locator(".meas-list .meas-name:visible").allInnerTexts(), ["Heightmm"], "and it shows straight away next time");
  });
});

test("e2e: chosen variables are kept per experiment, and one experiment written two ways is the same experiment", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    const r = await page.evaluate(() => (0, eval)(`
      setPicks("http://opensilex.test/id/experiment/a", ["v1"]);
      ({ same: picksOf("phis:id/experiment/a"), other: picksOf("http://opensilex.test/id/experiment/b"), have: isPicked(picksOf("phis:id/experiment/a"), "phis:id/v1") })`));
    assert.deepEqual(r.same, ["v1"], "the prefixed and the full form of one id are one experiment");
    assert.deepEqual(r.other, [], "another experiment has its own choice");
    assert.equal(r.have, true, "and a variable is found whichever way its id is written");
  });
});

test("e2e: the graph is a window, closed until asked for; Close and Escape shut it", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.goto(base + "/#browse");
    await idle(page);
    const pane = page.locator("#graphPane");
    assert.equal(await pane.isVisible(), false);
    await page.locator("#graphButton").click();
    assert.equal(await pane.evaluate((el) => getComputedStyle(el).position), "fixed");
    await page.locator("#graphClose").click();
    assert.equal(await pane.isVisible(), false);
    await page.locator("#graphButton").click();
    await page.keyboard.press("Escape");
    assert.equal(await pane.isVisible(), false);
  });
});

test("e2e: graph legend: each page switches on only what it shows, whatever was switched by hand before", async () => {
  const stub = { nodes: [...GRAPH_STUB.nodes, { id: "t:germ-1", type: "germplasm", label: "Bean" }, { id: "t:germ-2", type: "germplasm", label: "Pea" }],
    edges: [...GRAPH_STUB.edges, { source: "t:exp-1", target: "t:germ-1" }] };
  await withServerAndBrowser(async (base, page) => {
    const frame = await openGraph(page, base, stub);
    const on = (kinds: string) => frame.waitForFunction((kinds) => ["organization", "experiment", "site", "germplasm"].filter((k) => document.querySelector('#legend [data-t="' + k + '"]')!.getAttribute("aria-pressed") === "true").join() === kinds, kinds);
    const open = (id: string, type: string) => page.evaluate(([id, type]) => openNode({ id, type, label: id }), [id, type]);
    await on("organization,experiment,site"); // the front page: what the graph opens with
    await open("t:exp-1", "experiment");
    await on("organization,experiment,germplasm");
    await page.locator('#graphInfo [data-t="site"]').click(); // by hand: this page only
    await on("organization,experiment,site,germplasm");
    await open("t:org-b", "organization");
    await on("organization");
    await page.locator("#graphClose").click();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await open("t:exp-1", "experiment"); // closed, the graph keeps its size and follows along
    await page.locator("#graphButton").click();
    await on("organization,experiment,germplasm");
    assert.ok(await frame.evaluate(() => innerWidth > 0));
    assert.deepEqual(errors, []);
  });
});

test("e2e: several selected: the detail pane counts them by kind", async () => {
  await withServerAndBrowser(async (base, page) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(base + "/#browse");
    await idle(page);
    await page.evaluate(() => { selection = new Map([["a", { id: "a", type: "experiment", label: "Trial A" }], ["b", { id: "b", type: "experiment", label: "Trial B" }]]); renderDetail(); });
    const text = await page.locator("#detailBody").innerText();
    assert.match(text, /2\s+selected\s+experiment 2/);
    assert.doesNotMatch(text, /Trial A/, "not every name");
    assert.deepEqual(errors, []);
  });
});

test("e2e: a Browse list past 500 shows the first 500, the true count, and 'Show more' adds the next 500", async () => {
  await withServerAndBrowser(async (base, page) => {
    const devices = Array.from({ length: 1020 }, (_, i) => ({ id: `dev-${i}`, type: "device", label: `ZZ device ${String(i).padStart(4, "0")}` }));
    await page.route("**/api/devices", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(devices) }));
    await page.goto(base + "/#browse");
    await idle(page);
    await openRow(page, "Scientific Organization");
    await openRow(page, "Devices");
    await idle(page);
    assert.match(await page.locator("#paneCount").innerText(), /1020 items/);
    assert.equal(await page.locator("#rowlist .row[data-id^='dev-']").count(), 500);
    const more = page.locator("#rowlist .more-rows");
    assert.match(await more.innerText(), /Show 500 more \(520 not shown\)/);
    await more.click();
    await idle(page);
    assert.equal(await page.locator("#rowlist .row[data-id^='dev-']").count(), 1000);
    await page.locator("#rowlist .more-rows").click();
    await idle(page);
    assert.equal(await page.locator("#rowlist .row[data-id^='dev-']").count(), 1020);
    assert.equal(await page.locator("#rowlist .more-rows").count(), 0);
  });
});

test("e2e: the Overview chart draws one mean line per level of the first factor, starts on the first variable by name, and its legend switches levels with a click or Ctrl+click", async () => {
  await withTwoVariables(async () => {
    await withServerAndBrowser(async (base, page) => {
      const seen: string[] = [];
      await routeOverview(page, seen);
      await openStructuredExperiment(page, base, null);
      const means = page.locator(".ov-chart .g-plot polyline.g-mean");
      await means.first().waitFor();
      await page.locator(".ov-chart .ov-var").click();
      assert.deepEqual(await page.locator(".ov-chart .ov-menu .ov-opt").allInnerTexts(), ["NDVI", "Plant Height"], "alphabetical");
      await page.keyboard.press("Escape");
      assert.equal(await page.locator(".ov-chart .ov-menu:visible").count(), 0, "Escape closes the list");
      await page.locator(".ov-chart .ov-var").click();
      assert.equal(await page.locator(".ov-chart .ov-menu:visible").count(), 1);
      await page.locator(".ov-chart .rel-label").click(); // empty space: the page's selection code cancels the mousedown, so no blur happens
      assert.equal(await page.locator(".ov-chart .ov-menu:visible").count(), 0, "a click elsewhere closes the list");
      assert.equal(await means.count(), 2, "a mean line per GroupID level");
      assert.deepEqual(seen, ["var-2", "var-1"], "the start variable, then its neighbour read ahead so stepping with the arrow keys is instant");
      const leg = (i: number) => page.locator(".ov-chart .g-leg").nth(i);
      await leg(0).click();
      assert.equal(await means.count(), 1, "a click switches a level off");
      await leg(0).click();
      assert.equal(await means.count(), 2, "and on again");
      await leg(1).click({ modifiers: ["Control"] });
      assert.equal(await means.count(), 1, "Ctrl+click shows only that level");
      await leg(1).click({ modifiers: ["Control"] });
      assert.equal(await means.count(), 2, "Ctrl+click on the only one shows all");
      await page.locator(".ov-chart .ov-var").click();
      await page.locator(".ov-chart .ov-menu .ov-opt", { hasText: "Plant Height" }).click();
      await page.locator(".ov-chart .ov-var", { hasText: "Plant Height" }).waitFor();
      await means.first().waitFor();
      assert.ok(seen.includes("var-1"), "another variable is read when picked");
      // the arrow keys step through the variables and the chart follows at once, with the focus staying on the box
      await page.locator(".ov-chart .ov-var").focus();
      await page.keyboard.press("ArrowUp");
      await page.locator(".ov-chart .ov-var", { hasText: "NDVI" }).waitFor();
      assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("ov-var")), true, "the box keeps the focus");
      await page.keyboard.press("ArrowDown");
      await page.locator(".ov-chart .ov-var", { hasText: "Plant Height" }).waitFor();
      await page.keyboard.press("ArrowDown");
      assert.equal(await page.locator(".ov-chart .ov-var", { hasText: "Plant Height" }).count(), 1, "the last variable: nothing further");
      assert.equal(await page.locator("#chartGrid").count(), 0);
      await page.locator(".ov-chart .g-plot").click({ position: { x: 40, y: 40 } });
      await page.locator("#chartGrid .g-chart").first().waitFor();
    });
  });
});

test("e2e: the chosen variables on the Overview each have a x, and Clear takes them all off", async () => {
  await withTwoVariables(async () => {
    await withServerAndBrowser(async (base, page) => {
      await routeOverview(page);
      await openStructuredExperiment(page, base, null);
      await page.locator("#detailBody .var-pick").first().click();
      const dlg = page.locator("dialog.var-picker");
      await dlg.locator(".vp-item", { hasText: "NDVI" }).click();
      await dlg.locator(".vp-item", { hasText: "Plant Height" }).click({ modifiers: ["Control"] });
      await page.keyboard.press("Escape");
      await dlg.waitFor({ state: "detached" });
      assert.equal(await page.locator(".var-grid .chip-drop").count(), 2, "a x on each chosen variable");
      await page.locator(".var-grid .chip", { hasText: "NDVI" }).locator(".chip-drop").click();
      assert.equal(await page.locator(".var-grid .chip").count(), 1);
      assert.match(await page.locator(".var-grid .chip").innerText(), /Plant Height/);
      await page.locator(".var-clear").click();
      assert.equal(await page.locator(".var-grid .chip").count(), 0, "Clear takes every one off");
      assert.match(await page.locator("#detailBody .meas-empty").innerText(), /Choose variables/);
    });
  });
});

test("e2e: the variable picker is a selection list: click chooses one, Ctrl+click adds or removes, Shift+click a range, a drag a box, Clear none", async () => {
  const extra = [0, 1, 2, 3].map((n) => ({ id: `xv-${n}`, label: `Extra ${n}`, count: 5 }));
  STRUCT.variables.push(...extra);
  try {
    await withServerAndBrowser(async (base, page) => {
      await routeOverview(page);
      await openStructuredExperiment(page, base, null);
      await page.locator("#detailBody .var-pick").first().click();
      const dlg = page.locator("dialog.var-picker"), row = (n: number) => dlg.locator(".vp-item").nth(n);
      const chosen = async () => dlg.locator(".vp-item.on").evaluateAll((els) => els.map((e) => (e.firstChild as Text).textContent));
      assert.deepEqual(await dlg.locator(".vp-item").evaluateAll((els) => els.map((e) => (e.firstChild as Text).textContent)), ["Extra 0", "Extra 1", "Extra 2", "Extra 3", "Plant Height"], "one list, alphabetical");
      await row(1).click();
      assert.deepEqual(await chosen(), ["Extra 1"]);
      await row(3).click({ modifiers: ["Control"] });
      assert.deepEqual(await chosen(), ["Extra 1", "Extra 3"], "Ctrl+click adds");
      await row(3).click({ modifiers: ["Control"] });
      assert.deepEqual(await chosen(), ["Extra 1"], "and removes");
      await row(1).click(); // the last click is the range's start
      await row(3).click({ modifiers: ["Shift"] });
      assert.deepEqual(await chosen(), ["Extra 1", "Extra 2", "Extra 3"], "Shift+click chooses the range from the last click");
      await row(0).click();
      assert.deepEqual(await chosen(), ["Extra 0"], "a plain click replaces the choice");
      const a = (await row(1).boundingBox())!, z = (await row(3).boundingBox())!;
      await page.mouse.move(a.x + a.width - 30, a.y + 3);
      await page.mouse.down();
      await page.mouse.move(a.x + a.width - 20, a.y + 20, { steps: 3 });
      await page.mouse.move(z.x + 60, z.y + z.height - 3, { steps: 5 });
      await page.mouse.up();
      assert.deepEqual(await chosen(), ["Extra 1", "Extra 2", "Extra 3"], "a drag chooses the rows the box touches");
      await dlg.locator("[data-clear]").click();
      assert.deepEqual(await chosen(), []);
      assert.match(await dlg.locator(".vp-head").innerText(), /chosen \(0\)/i);
    });
  } finally {
    STRUCT.variables.length -= extra.length;
  }
});

test("e2e: Show growth is offered only when a picked plant has a scan picture", async () => {
  const mine = [{ plant: "so-p1", name: "PB001", id: "t1", view: "v1" }], other = [{ plant: "so-zz", name: "Other", id: "t2", view: "v2" }];
  for (const [tops, shown, why] of [[[], 0, "plants are picked but the experiment has no scans"], [other, 0, "scans exist, but not for any picked plant"], [mine, 1, "a picked plant has a scan"]] as const) {
    await withServerAndBrowser(async (base, page) => {
      const scans = tops.length ? [{ scan: "s1", scanned: "so-b", name: "Block 1", date: "2026-01-01T10:00:00Z", tops }] : [];
      await page.route("**/api/scans/grid*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ scans }) }));
      await openStructuredExperiment(page, base, "plants");
      await page.locator('.hx-head[data-id="fac-g"]').click({ modifiers: ["Control"] });
      await idle(page);
      assert.equal(await page.locator("#showGrowthBtn").count(), shown, why);
    });
  }
});

test("e2e: a drag window picks the variable chips it touches on the Variables tab", async () => {
  await withTwoVariables(async () => {
    await withServerAndBrowser(async (base, page) => {
      await openStructuredExperiment(page, base, "variables");
      const chips = page.locator("#variablesBody .var-grid .chip");
      assert.equal(await chips.count(), 2);
      const a = (await chips.first().boundingBox())!, z = (await chips.nth(1).boundingBox())!;
      const below = Math.max(a.y + a.height, z.y + z.height) + 30; // empty space under the chips
      await page.mouse.move(a.x + 20, below);
      await page.mouse.down();
      await page.mouse.move(a.x + 40, below - 30, { steps: 3 });
      await page.mouse.move(z.x + z.width - 10, Math.min(a.y, z.y) + 2, { steps: 6 });
      await page.mouse.up();
      await idle(page);
      assert.deepEqual((await page.evaluate(() => [...selection.keys()])).sort(), ["var-1", "var-2"], "a window over the chips picks them");
    });
  });
});

test("e2e: a drag window started outside the factor boxes picks the plants of every box it touches", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openStructuredExperiment(page, base, "plants");
    const plants = page.locator(".hx[data-hx=plant]");
    const first = (await plants.first().boundingBox())!, lastBox = await page.locator("#detailBody .hx-fac").last().boundingBox();
    let low = 0;
    for (const n of await plants.count() ? [...Array(await plants.count()).keys()] : []) { const r = (await plants.nth(n).boundingBox())!; low = Math.max(low, r.y + r.height); }
    low = Math.max(low, lastBox ? lastBox.y + lastBox.height : 0) + 30; // empty space under every box
    await page.mouse.move(first.x + 10, low);
    await page.mouse.down();
    await page.mouse.move(first.x + 30, low - 40, { steps: 3 });
    await page.mouse.move(first.x + 900, first.y - 2, { steps: 8 });
    await page.mouse.up();
    await idle(page);
    const ids = await page.evaluate(() => [...selection.keys()]);
    for (const p of ["so-p1", "so-p2", "so-p3"]) assert.ok(ids.includes(p), `${p} is in the window`);
  });
});

test("e2e: the About block labels the URI, lets it be selected with the mouse and has a Copy button", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await openStructuredExperiment(page, base, null);
    await page.locator("details.about > summary").click();
    assert.equal((await page.locator(".about .node-uri-label").innerText()).trim().toLowerCase(), "uri");
    await page.locator(".about .node-uri").click({ clickCount: 3 });
    assert.equal(await page.evaluate(() => getSelection()!.toString().trim()), "exp-1", "the page's selection code leaves the text alone, so the mouse can select it");
    await page.locator(".about .uri-copy").click();
    await page.locator("#toast.show", { hasText: "URI copied" }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "exp-1");
  });
});

test("e2e: an experiment with values but no factor charts every object as one line", async () => {
  await withTwoVariables(async () => {
    await withServerAndBrowser(async (base, page) => {
      await routeOverview(page);
      const noFactor = { ...STRUCT, factors: [], other: [1, 2, 3].map((n) => ({ id: `so-p${n}`, label: `PB00${n}` })) };
      await openStructuredExperiment(page, base, null, noFactor);
      await page.locator(".ov-chart .g-plot polyline.g-mean").first().waitFor();
      assert.equal(await page.locator(".ov-chart .g-plot polyline.g-mean").count(), 1, "one line for all the objects");
      assert.deepEqual(await page.locator(".ov-chart .g-leg").allInnerTexts(), ["All objects"]);
      await page.locator(".ov-chart .ov-var").focus();
      await page.keyboard.press("ArrowDown");
      await page.locator(".ov-chart .ov-var", { hasText: "Plant Height" }).waitFor();
      assert.equal(await page.locator(".ov-chart .g-plot polyline.g-mean").count(), 1);
    });
  });
});

test("e2e: a variable measured on one day only is drawn as a curve of values per level on one axis, and the legend still switches levels", async () => {
  await withTwoVariables(async () => {
    await withServerAndBrowser(async (base, page) => {
      await page.route("**/api/experiment-overview*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
        variable: { id: "var-2", name: "NDVI", unit: "" }, columns: [{ key: "2025-10-22", times: ["10:00"] }],
        plants: [1, 2, 3].map((n) => ({ id: `so-p${n}`, values: [{ v: n * 10, at: "10:00" }] })),
      }) }));
      await openStructuredExperiment(page, base, null);
      const curves = page.locator(".ov-chart .g-plot polyline.g-mean");
      await curves.first().waitFor();
      assert.equal(await curves.count(), 2, "a curve per GroupID level");
      assert.match(await page.locator(".ov-chart .g-xa").innerText(), /10[\s\S]*30/, "one value axis, lowest to highest over every level");
      await page.locator(".ov-chart .g-leg").first().click();
      assert.equal(await curves.count(), 1, "a level switched off");
    });
  });
});

test("e2e: a plain click on a scan grid picture opens just that scan in full screen, with no date slider (the timelapse is Show growth's)", async () => {
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const view = (n: number) => { const b = Buffer.alloc(n * 16); for (let i = 0; i < n; i++) b.writeFloatLE(i * 10, i * 16 + 8); return b; };
    await page.route("**/api/datafiles*", (r) => r.fulfill(json(new URL(r.request().url()).searchParams.get("experiment") ? [] : [{ id: "cat-datafiles/exp-1", type: "category", label: "Exp one", hint: "9 files" }])));
    const scan = (d: number) => ({ scan: d + "_a", scanned: "so-b1", name: "Block 1", date: `2026-01-0${d}T10:00:00Z`, tops: [{ plant: "so-1", name: "B1-C1", id: "t" + d, view: "v" + d }] });
    await page.route("**/api/scans/grid*", (r) => r.fulfill(json({ scans: [scan(1), scan(2), scan(3)] })));
    const views: string[] = [];
    await page.route("**/api/scans/content*", (r) => { const id = new URL(r.request().url()).searchParams.get("id")!; if (id.startsWith("v")) views.push(id); return id.startsWith("v")
      ? r.fulfill({ status: 200, contentType: "application/octet-stream", body: view(2 * Number(id.slice(1))) }) : r.fulfill({ status: 200, contentType: "image/png", body: png }); });
    await page.goto(base + "/#browse");
    await idle(page);
    await page.click('.row[data-id="cat-data"] .row-open');
    await page.click('.row[data-id="cat-datafiles"] .row-open');
    await page.click('.row[data-id="cat-datafiles/exp-1"] .row-open');
    await page.locator("#detailBody .scan-grid").waitFor();
    await page.locator("#detailBody .scan-grid tbody tr").nth(1).locator("img").click(); // 2 Jan (newest first)
    const fs = page.locator(".scan-fs"), cap = fs.locator(".scan-fs-cap");
    await cap.filter({ hasText: "4 points" }).waitFor();
    assert.match(await cap.innerText(), /^B1-C1 · 2 Jan 2026/);
    assert.equal(await fs.locator(".scan-fs-series").count(), 0, "no date slider: it is one scan");
    assert.deepEqual(views, ["v2"], "only that scan is read");
    await fs.getByRole("button", { name: "Plant page" }).waitFor();
  });
});

test("e2e: an \"already in PHIS\" badge in the import's lists is a button: a menu to look at the thing in the portal or in PHIS", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const plan = { instrument: "TraitFinder (PlantEye)", experiment: { name: "Barley 2024", startDate: "2025-10-22", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: [{ name: "Height", id: "http://x/id/variable/height" }], missing: [], parts: [] }, objects: { count: 1, kinds: [{ type: "plant", count: 1 }], sample: [] }, warnings: [] };
    await page.route("**/api/import/plan", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(plan) }));
    await page.route("**/api/import/inspect*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ kind: "variables", total: 2, page: 0, rows: [
      { name: "Height", entity: "Plant", characteristic: "Height", method: "Scan", unit: "mm", status: "already in PHIS", uri: "http://x/id/variable/height" },
      { name: "Hue", entity: "Plant", characteristic: "Hue", method: "Scan", unit: "", status: "new" }] }) }));
    await page.goto(base + "/#import");
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await page.locator("#importRunBtn").waitFor();
    await page.locator('.import-tab[data-tab="variables"]').click();
    await page.locator('.import-section[data-section="variables"] .import-inspect').click();
    const win = page.locator("dialog.inspect-window");
    await win.locator("table").waitFor();
    assert.equal(await win.locator(".pill-link").count(), 1, "only the one that is in PHIS can be looked at");
    assert.equal(await win.locator("span.pill").count(), 1, "the new one is a plain label");
    await win.locator(".pill-link").click();
    assert.deepEqual(await page.locator(".pill-menu button").allInnerTexts(), ["Show in the portal", "Show in PHIS"]);
    await page.context().route("**/app/variable/**", (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<title>PHIS</title>" })); // no PHIS to reach in CI: the address is what is checked
    const [popup] = await Promise.all([page.waitForEvent("popup"), page.locator(".pill-menu [data-act=phis]").click()]);
    assert.match(popup.url(), /\/app\/variable\/details\/http%3A%2F%2Fx%2Fid%2Fvariable%2Fheight/, "PHIS's own page for that variable");
    await popup.close().catch(() => {});
  });
});

test("e2e: a reused factor says how many experiments use it and lists them in a window of their own", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const plan = { instrument: "TraitFinder (PlantEye)", experiment: { name: "Barley 2024", startDate: "2025-10-22", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [],
      factors: [{ name: "Treatment", levels: ["a", "b"], exists: true, newLevels: [], reuse: { uri: "f:t", name: "Treatment", unit: null, levels: ["a", "b"], usedBy: ["E one", "E two", "E three"], usedByIds: ["exp:1", "exp:2", "exp:3"], auto: true } }],
      vocabulary: [], variables: { existing: [], missing: [], parts: [] }, objects: { count: 1, kinds: [{ type: "plant", count: 1 }], sample: [] }, warnings: [] };
    await page.route("**/api/import/plan", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(plan) }));
    await page.goto(base + "/#import");
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await page.locator("#importRunBtn").waitFor();
    await page.locator('.import-tab[data-tab="factors"]').click();
    const sec = page.locator('[data-section="factors"]');
    assert.doesNotMatch(await sec.innerText(), /E one/, "the names are not in the line");
    assert.match(await sec.innerText(), /used by 3 experiments/);
    await sec.locator(".used-by-btn").click();
    const win = page.locator("dialog.used-by-window");
    await win.waitFor();
    assert.deepEqual(await win.locator(".used-row span").allInnerTexts(), ["E one", "E two", "E three"]);
    assert.equal(await win.locator(".used-row a").count(), 3, "each has a link to PHIS");
    await win.locator("[data-close]").click();
    await win.waitFor({ state: "detached" });
  });
});

test("e2e: the import's scans window makes a picture for every scan, not only the newest of each group", async () => {
  const { ply, tarGz, zip } = await import("./fixtures/scan-fixtures.ts");
  const point = (y: number, unit: number) => ({ x: y % 3, y, z: y % 5, unit });
  const cloud = () => ply([point(0, 6), point(1, 6), point(50, 7), point(51, 7)]);
  const archive = tarGz({ "scans/3_20260102T030405_full.ply": cloud(), "scans/3_20260109T030405_full.ply": cloud(), "scans/3_20260116T030405_full.ply": cloud() });
  const sheet = new TextEncoder().encode("unit,timestamp\n3:1:1,2026-01-02 04:04:05\n");
  const upload = Buffer.from(zip({ "t/PLY_Files/3D.tar.gz": archive, "t/Sheets/sheet.csv": sheet }));
  await withServerAndBrowser(async (base, page) => {
    const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    await page.route("**/api/import/plan", (r) => r.fulfill(json({
      instrument: "TraitFinder (HortControl export)", experiment: { name: "UiT trial", startDate: "2025-11-25", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: [], missing: [], parts: [] }, objects: { count: 3, kinds: [{ type: "plot", count: 1 }], sample: [] },
      original: { experiment: { name: "UiT trial", startDate: "2025-11-25" }, germplasm: [], factors: [], variables: [] }, edits: {}, warnings: [],
    })));
    await page.goto(base + "/#import");
    await idle(page);
    await page.setInputFiles("#importFile", { name: "export.zip", mimeType: "application/zip", buffer: upload });
    await page.locator("#importRunBtn").waitFor();
    await tab(page, "scans");
    await page.locator("#scanList").waitFor();
    await page.locator("#scanList").click();
    const win = page.locator("dialog.inspect-window");
    await win.locator("figure").first().waitFor();
    assert.equal(await win.locator("figure").count(), 3, "three scans of one block");
    await page.waitForFunction(() => document.querySelectorAll("dialog.inspect-window .inspect-thumb img").length === 3, null, { timeout: 20000 });
    await page.waitForFunction(() => !document.querySelector("#scPics")?.textContent);
  });
});

test("e2e: an experiment with scans but no values shows the newest scan of each level in place of a chart; a picture opens in 3D", async () => {
  await withServerAndBrowser(async (base, page) => {
    const top = (n: number) => ({ plant: `so-p${n}`, name: `PB00${n}`, id: `t${n}`, view: `v${n}` });
    await page.route("**/api/scans/grid*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ scans: [
      { scan: "s1", scanned: "so-a", name: "A", date: "2026-01-01T10:00:00Z", levels: { GroupID: "1" }, tops: [top(1)] },
      { scan: "s2", scanned: "so-a", name: "A", date: "2026-01-05T10:00:00Z", levels: { GroupID: "1" }, tops: [top(2)] },
      { scan: "s3", scanned: "so-b", name: "B", date: "2026-01-03T10:00:00Z", levels: { GroupID: "2" }, tops: [top(3)] }] }) }));
    await page.route("**/api/scans/content*", (r) => r.fulfill({ status: 200, contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64") }));
    await openStructuredExperiment(page, base, null, { ...STRUCT, variables: [] });
    const shots = page.locator(".ov-empty .ov-shot");
    await shots.first().waitFor();
    assert.deepEqual(await shots.locator("span").allInnerTexts(), ["1", "2"], "one picture per level");
    assert.match((await shots.first().getAttribute("title"))!, /PB002 · 5 Jan 2026/, "the newest scan of that level");
    assert.match(await page.locator(".ov-facts").innerText(), /3 scans · newest 5 Jan 2026/);
  });
});

test("e2e: an experiment with objects but no scans or values says so and offers the way to import", async () => {
  await withServerAndBrowser(async (base, page) => {
    await page.route("**/api/scans/grid*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ scans: [] }) }));
    await openStructuredExperiment(page, base, null, { ...STRUCT, variables: [] });
    await page.locator(".ov-empty .ov-start").waitFor();
    assert.match(await page.locator(".ov-empty").innerText(), /4 objects[\s\S]*No scans or measurements yet/);
    await page.locator(".ov-empty .ov-start").click();
    await page.waitForFunction(() => location.hash === "#setup");
  });
});

test("e2e: an empty experiment's Overview points to Set up", async () => {
  await withServerAndBrowser(async (base, page) => {
    await openStructuredExperiment(page, base, null, { truncated: false, variables: [], factors: [], other: [] });
    // the real server sends no relations at all for a brand-new experiment: the page must still be the tabbed one
    await page.route("**/api/node-detail*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ uri: "exp-1", actions: ["rename", "delete", "link"], relations: [], structure: { truncated: false, variables: [], factors: [], other: [] } }) }));
    await page.evaluate(() => { delete NODE_DETAIL["exp-1"]; return openNode({ id: "exp-1", type: "experiment", label: "Trial" }); });
    await idle(page);
    assert.doesNotMatch(await page.locator("#detailBody").innerText(), /No connections found/);
    assert.match(await page.locator(".ov-empty").innerText(), /Nothing here yet/);
    await page.locator(".ov-empty .ov-start").click();
    await page.waitForFunction(() => location.hash === "#setup");
    await page.locator("h3.overview-h", { hasText: "Trial" }).waitFor();
  });
});

test("e2e: the Overview opens on facts that lead to their tabs (scans with the last date) and a Start here row that does the same as the buttons below", async () => {
  await withTwoVariables(async () => {
    await withServerAndBrowser(async (base, page) => {
      await page.route("**/api/scans/grid*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ scans: [
        { scan: "s1", scanned: "so-b", name: "Block 1", date: "2026-01-01T10:00:00Z", tops: [{ plant: "so-p1", name: "PB001", id: "t1", view: "v1" }] },
        { scan: "s2", scanned: "so-b", name: "Block 1", date: "2026-01-09T10:00:00Z", tops: [{ plant: "so-p1", name: "PB001", id: "t2", view: "v2" }] }] }) }));
      await routeOverview(page);
      await openStructuredExperiment(page, base, null);
      const facts = page.locator(".ov-facts-row .ov-fact:visible");
      await page.locator(".ov-facts-row .ov-scans:visible").waitFor();
      assert.deepEqual(await facts.locator("b").allInnerTexts(), ["4", "2", "2", "2"]);
      assert.match(await page.locator(".ov-scans").innerText(), /scans · last 9 Jan 2026/);
      assert.match(await page.locator(".ov-facts-row .ov-fact").nth(1).innerText(), /1,209 values/);
      await page.locator('.ov-start-row [data-do=".var-pick"]').click();
      await page.locator("dialog").first().waitFor();
      await page.keyboard.press("Escape");
      await page.locator(".ov-facts-row .ov-fact", { hasText: "factors" }).click();
      await page.locator('button.dtab[data-dtab="factors"].on').waitFor();
    });
  });
});

test("e2e: a new plan arriving while the owner is in the device box leaves them there, with what they typed and the list open", async () => {
  await withServerAndBrowser(async (base, page) => {
    await setupStubs(page);
    const plan = { instrument: "TraitFinder (PlantEye)", experiment: { name: "Barley 2024", startDate: "2025-10-22", exists: false },
      germplasm: { existing: [], missing: [], ambiguous: [], codes: [] }, speciesOptions: [], factors: [], vocabulary: [],
      variables: { existing: [], missing: [], parts: [] }, objects: { count: 1, kinds: [{ type: "plant", count: 1 }], sample: [] }, warnings: [],
      places: { count: 1 }, options: { devices: [{ id: "d1", label: "UiT-TraitFinder", facility: { name: "Hall" } }, { id: "d2", label: "Nikon Z6III" }], persons: [], groups: [] } };
    let release!: () => void, calls = 0;
    const gate = new Promise<void>((r) => { release = r; });
    await page.route("**/api/import/plan", async (r) => { if (++calls > 1) await gate; await r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(plan) }); });
    await page.goto(base + "/#import");
    await page.locator("#importFile").setInputFiles({ name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await tab(page, "choices");
    await page.locator("#importDeviceAdd").click();
    await page.locator("#importDeviceMenu button", { hasText: "UiT" }).click(); // a pick asks for a new plan, which is held back
    await page.locator("#importDeviceAdd").fill("Nik");
    await page.locator("#importDeviceMenu").waitFor();
    release(); // the new plan arrives and the review is drawn again
    await page.locator("#importRunBtn:not([data-planning])").waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.id), "importDeviceAdd", "still in the device box");
    assert.equal(await page.locator("#importDeviceAdd").inputValue(), "Nik");
    assert.equal(await page.locator("#importDeviceMenu").isVisible(), true, "the list is still open");
    assert.equal(await page.locator("#importDevice .import-chip").count(), 1, "the earlier pick is kept");
    assert.equal(await page.locator("#importUndoEdits").count(), 0, "choosing a device is not a changed name: no \"You changed some of the file's names\" notice");
  });
});
