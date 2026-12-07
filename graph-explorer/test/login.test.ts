import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { handleRequest, _resetAuthCacheForTests } from "../src/index.ts";

// Login mode (no PHIS_AUTH=service): the server acts as whoever's PHIS cookie came with the request. PHIS is stubbed.
const nativeFetch = globalThis.fetch;
export const jwt = (sub: string, secondsLeft = 2700, claims: object = { credentials_list: ["experiment-access"] }) =>
  ["x", Buffer.from(JSON.stringify({ sub, email: `${sub}@example.org`, name: `Person ${sub}`, exp: Math.floor(Date.now() / 1000) + secondsLeft, ...claims })).toString("base64url"), "y"].join(".");
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const anonymous = (v: boolean) => json(200, { result: { userIsAnonymous: v } });
const cookie = (token: string) => ({ cookie: `other=1; opensilex-token=${token}` });

type Call = { url: string; auth: string; method: string };
type Phis = (c: Call) => Response | Promise<Response>;
const accepting: Phis = (c) => c.url.includes("/vuejs/user_config") ? anonymous(false) : json(200, { result: [] });

async function withLogin(phis: Phis, fn: (base: string, calls: Call[]) => Promise<void>) {
  const mode = process.env.PHIS_AUTH;
  delete process.env.PHIS_AUTH;
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const c = { url: String(url), auth: String((init.headers as Record<string, string>)?.Authorization ?? ""), method: init.method ?? "GET" };
    calls.push(c);
    return phis(c);
  }) as typeof fetch;
  const server = createServer(handleRequest);
  await new Promise<void>((r) => server.listen(0, r));
  try {
    await fn(`http://localhost:${(server.address() as { port: number }).port}`, calls);
  } finally {
    await new Promise((r) => server.close(r));
    globalThis.fetch = nativeFetch;
    if (mode === undefined) delete process.env.PHIS_AUTH; else process.env.PHIS_AUTH = mode;
    _resetAuthCacheForTests();
  }
}

test("login: no cookie or a rejected token gets 401 and reaches no data", async () => {
  await withLogin((c) => anonymous(c.url.includes("/vuejs/user_config")), async (base, calls) => {
    for (const headers of [{}, { cookie: "opensilex-token-x=abc" }, cookie(jwt("forged")), cookie("not-a-jwt")]) {
      const res = await nativeFetch(`${base}/api/organizations`, { headers: headers as Record<string, string> });
      assert.equal(res.status, 401);
      assert.equal(res.headers.get("x-sign-in"), "1");
      assert.equal((await res.json()).error, "Sign in to PHIS to use the portal.");
    }
    assert.ok(calls.every((c) => c.url.includes("/vuejs/user_config")), "only the check reached PHIS");
  });
});

test("login: a logged-out user (PHIS 403 on the check) gets 401", async () => {
  await withLogin(() => json(403, { result: { message: "User not found" } }), async (base) => {
    const res = await nativeFetch(`${base}/api/organizations`, { headers: cookie(jwt("gone")) });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("x-sign-in"), "1");
  });
});

test("login: PHIS down during the check is a 502, not a sign-in request", async () => {
  await withLogin(() => json(500, {}), async (base) => {
    const res = await nativeFetch(`${base}/api/organizations`, { headers: cookie(jwt("down")) });
    assert.equal(res.status, 502);
    assert.equal(res.headers.get("x-sign-in"), null);
  });
});

test("login: each request calls PHIS with its own token, also when two overlap, and never authenticates", async () => {
  const [a, b] = [jwt("a"), jwt("b")];
  let release!: () => void;
  const bothIn = new Promise<void>((r) => (release = r));
  let waiting = 0;
  await withLogin(async (c) => {
    if (c.url.includes("/vuejs/user_config")) return anonymous(false);
    if (++waiting === 2) release();
    await bothIn;
    return json(200, { result: [] });
  }, async (base, calls) => {
    const res = await Promise.all([a, b].map((t) => nativeFetch(`${base}/api/organizations`, { headers: cookie(t) })));
    assert.deepEqual(res.map((r) => r.status), [200, 200]);
    assert.deepEqual(calls.filter((c) => c.url.includes("/core/organisations")).map((c) => c.auth).sort(), [`Bearer ${a}`, `Bearer ${b}`].sort());
    assert.ok(!calls.some((c) => c.url.includes("/security/authenticate")));
  });
});

test("login: PHIS 403 on a route stays 403 with PHIS's message, asked once, with no sign-in request", async () => {
  await withLogin((c) => c.url.includes("/vuejs/user_config") ? anonymous(false) : json(403, { result: { message: "You can't see organizations" } }), async (base, calls) => {
    const res = await nativeFetch(`${base}/api/organizations`, { headers: cookie(jwt("limited")) });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("x-sign-in"), null);
    assert.match((await res.json()).error, /You can't see organizations/);
    assert.equal(calls.filter((c) => c.url.includes("/core/organisations")).length, 1);
  });
});

test("login: the page and /api/instance need no cookie; /api/whoami names the signed-in person", async () => {
  await withLogin(accepting, async (base) => {
    assert.equal((await nativeFetch(`${base}/`)).status, 200);
    assert.equal((await nativeFetch(`${base}/api/instance`)).status, 200);
    assert.equal((await nativeFetch(`${base}/api/whoami`)).status, 401);
    const me = await (await nativeFetch(`${base}/api/whoami`, { headers: cookie(jwt("a")) })).json();
    assert.equal(me.service, false);
    assert.equal(me.name, "Person a");
    assert.equal(me.email, "a@example.org");
  });
});

test("login: a change still needs the write header", async () => {
  await withLogin(accepting, async (base, calls) => {
    const res = await nativeFetch(`${base}/api/create`, { method: "POST", headers: cookie(jwt("a")), body: "{}" });
    assert.equal(res.status, 403);
    assert.deepEqual(calls, []);
  });
});

test("login: two accounts never share a cached graph", async () => {
  const [a, b] = [jwt("a"), jwt("b")];
  await withLogin((c) => c.url.includes("/vuejs/user_config") ? anonymous(false)
    : c.url.includes("/core/organisations") ? json(200, { result: c.auth === `Bearer ${a}` ? [{ uri: "phis:org-a", name: "Org of A" }] : [] })
    : json(200, { result: [] }), async (base) => {
    const graphAs = async (t: string) => (await nativeFetch(`${base}/api/graph`, { headers: cookie(t) })).text();
    assert.match(await graphAs(a), /Org of A/);
    assert.doesNotMatch(await graphAs(b), /Org of A/);
    assert.match(await graphAs(a), /Org of A/);
  });
});

test("login: an import with under 15 minutes left is refused before anything is written", async () => {
  await withLogin(accepting, async (base, calls) => {
    const res = await nativeFetch(`${base}/api/import/run`, { method: "POST", headers: { ...cookie(jwt("a", 600)), "X-Graph-Explorer": "1" }, body: "PK" });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, "Your PHIS sign-in ends in less than 15 minutes. Log out and in again in PHIS, then import.");
    assert.ok(calls.every((c) => c.url.includes("/vuejs/user_config")));
  });
});

test("sign-in dialog: shown once for many refused calls, survives Escape, closes by itself and retries", async () => {
  await withLogin(accepting, async (base) => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const asked: { path: string; status: number }[] = [];
      page.on("response", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/")) asked.push({ path: u.pathname + u.search, status: r.status() }); });
      await page.goto(`${base}/#browse`);
      await page.waitForSelector("#signin[open]");
      assert.equal(await page.locator("#signin").count(), 1);
      assert.equal(await page.getAttribute("#signin a", "href"), "/app/");
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await page.waitForSelector("#signin[open]");
      await context.addCookies([{ name: "opensilex-token", value: jwt("a"), url: base }]);
      await page.waitForSelector("#signin[open]", { state: "detached" });
      await page.waitForFunction(() => document.getElementById("who")!.textContent === "Person a");
      await page.waitForLoadState("networkidle");
      const refused = asked.filter((r) => r.status === 401 && r.path !== "/api/whoami");
      // The embedded graph waits on its own timer, so its retry may come a few seconds after the page's.
      for (const r of refused) {
        for (let i = 0; i < 100 && !asked.some((x) => x.path === r.path && x.status !== 401); i++) await new Promise((done) => setTimeout(done, 100));
        assert.ok(asked.some((x) => x.path === r.path && x.status !== 401), `retried: ${r.path}`);
      }

      // Signed out again: the next call brings the dialog back over the same view.
      const before = page.url();
      await context.clearCookies();
      await page.evaluate(() => { fetch("api/organizations"); });
      await page.waitForSelector("#signin[open]");
      assert.equal(page.url(), before);

      // Somebody else signs in: the page starts over instead of showing them the first person's things.
      await page.evaluate(() => { (window as any).__before = true; });
      await context.addCookies([{ name: "opensilex-token", value: jwt("b"), url: base }]);
      await page.waitForFunction(() => !(window as any).__before && document.getElementById("who")?.textContent === "Person b");
    } finally {
      await browser.close();
    }
  });
});

test("pages are sent with a policy that only lets them connect to their own address", async () => {
  await withLogin(accepting, async (base) => {
    for (const path of ["/", "/graph"]) {
      const policy = (await nativeFetch(`${base}${path}`)).headers.get("content-security-policy") ?? "";
      assert.match(policy, /connect-src 'self';/, path);
      assert.match(policy, /default-src 'self';/, path);
    }
  });
});

test("script injection: hostile text from PHIS is shown, never run, on every kind of page", async () => {
  const evil = `"><img src=x onerror="window.__xss=1">`;
  const rec = { uri: "phis:x", name: evil, label: evil, title: evil, short_name: evil, description: evil, rdf_type: "vocabulary:Device", rdf_type_name: evil, symbol: evil, first_name: evil, last_name: evil, email: evil, code: evil, species_name: evil };
  await withLogin((c) => c.url.includes("/vuejs/user_config") ? anonymous(false)
    : json(200, { metadata: { pagination: { totalCount: 1 } }, result: /\/[^/?]*%3A[^/?]*($|\?)/.test(c.url) ? rec : [rec] }), async (base) => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      await context.addCookies([{ name: "opensilex-token", value: jwt("a"), url: base }]);
      const page = await context.newPage();
      // Settled = no API call unanswered for half a second (the embedded graph keeps "networkidle" away).
      const pending = new Set<import("playwright").Request>();
      page.on("request", (r) => { if (r.url().includes("/api/")) pending.add(r); });
      for (const done of ["requestfinished", "requestfailed"] as const) page.on(done, (r) => pending.delete(r));
      const clean = async (where: string) => {
        const give = Date.now() + 15_000;
        for (let calm = 0; calm < 5; ) {
          await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
          calm = pending.size ? 0 : calm + 1;
          assert.ok(Date.now() < give, `${where}: no answer for ${[...pending].map((r) => r.url().split("/api/")[1].slice(0, 60)).join(", ")}`);
        }
        assert.equal(await page.evaluate(() => (window as any).__xss), undefined, where);
        assert.equal(await page.locator('img[src="x"]').count(), 0, where);
      };
      for (const hash of ["#overview", "#import", "#setup", "#browse"]) { await page.goto(`${base}/${hash}`); await clean(hash); }
      const types: string[] = await page.evaluate("Object.keys(TYPES).filter(t => t !== 'category')");
      assert.ok(types.length > 10);
      for (const type of types) {
        await page.evaluate(([t, l]) => { (window as any).openRelatedNode({ id: "phis:x", type: t, label: l }); }, [type, evil]);
        await clean(`detail page: ${type}`);
      }
      await page.fill("#searchInput", "img");
      await clean("search");
      await page.goto(`${base}/graph`);
      await clean("graph");
    } finally {
      await browser.close();
    }
  });
});

test("after a note is unlinked, its page shows the new targets at once", async () => {
  let targets = ["phis:dev-1", "phis:dev-2"];
  const phis: Phis = (c) => {
    if (c.url.includes("/vuejs/user_config")) return anonymous(false);
    if (c.method === "PUT") { targets = ["phis:dev-2"]; return json(200, { result: "phis:n-1" }); }
    if (c.url.includes("/core/annotations/")) return json(200, { result: { uri: "phis:n-1", description: "Checked", motivation: "oa:commenting", targets } });
    if (c.url.includes("/core/uri_search/")) return json(200, { result: { name: decodeURIComponent(c.url.split("/").pop()!), context: "x/set/device" } });
    return json(200, { result: [] });
  };
  await withLogin(phis, async (base) => {
    const headers = { ...cookie(jwt("a")), "X-Graph-Explorer": "1", "Content-Type": "application/json" };
    const page = async () => (await nativeFetch(`${base}/api/node-detail?type=annotation&id=phis%3An-1`, { headers })).text();
    assert.match(await page(), /dev-1/);
    const res = await nativeFetch(`${base}/api/node`, { method: "PUT", headers, body: JSON.stringify({ type: "annotation", id: "phis:n-1", unlink: { field: "targets_device", uri: "phis:dev-1" } }) });
    assert.equal(res.status, 200, await res.text());
    assert.doesNotMatch(await page(), /dev-1/);
  });
});

test("login: an account without a right still gets the rest of the graph", async () => {
  const phis: Phis = (c) => c.url.includes("/vuejs/user_config") ? anonymous(false)
    : /\/core\/(devices|scientific_objects)/.test(c.url) ? json(403, { result: { message: "no" } })
    : c.url.includes("/core/organisations") ? json(200, { result: [{ uri: "phis:org", name: "Still here" }] })
    : c.url.includes("/core/facilities") ? json(200, { result: [{ uri: "phis:fac", name: "Fac" }] })
    : c.url.includes("/core/experiments?") ? json(200, { result: [{ uri: "phis:exp", name: "Exp" }] })
    : json(200, { result: [] });
  await withLogin(phis, async (base) => {
    const res = await nativeFetch(`${base}/api/graph`, { headers: cookie(jwt("limited")) });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Still here/);
  });
});

test("login: whoami tells accounts apart even when neither has an email", async () => {
  await withLogin(accepting, async (base) => {
    const me = await (await nativeFetch(`${base}/api/whoami`, { headers: cookie(jwt("phis:account-1")) })).json();
    assert.equal(me.account, "phis:account-1");
  });
});

test("login: an account whose profile gives no rights gets nothing, and is told why", async () => {
  await withLogin(accepting, async (base, calls) => {
    for (const claims of [{}, { credentials_list: [] }, { is_admin: false, credentials_list: [] }]) {
      const headers = cookie(jwt("nobody", 2700, claims));
      const res = await nativeFetch(`${base}/api/organizations`, { headers });
      assert.equal(res.status, 403);
      assert.equal(res.headers.get("x-sign-in"), null);
      assert.match((await res.json()).error, /no rights/);
      assert.equal((await (await nativeFetch(`${base}/api/whoami`, { headers })).json()).noRights, true);
    }
    assert.ok(calls.every((c) => c.url.includes("/vuejs/user_config")), "no data was read");
    // An administrator's token lists no rights at all: PHIS gives them every one.
    assert.equal((await nativeFetch(`${base}/api/organizations`, { headers: cookie(jwt("boss", 2700, { is_admin: true })) })).status, 200);
  });
});

test("an account without rights sees one explanation in the page", async () => {
  await withLogin(accepting, async (base) => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      await context.addCookies([{ name: "opensilex-token", value: jwt("nobody", 2700, {}), url: base }]);
      const page = await context.newPage();
      await page.goto(`${base}/#browse`);
      await page.waitForSelector("#signin[open]");
      assert.match((await page.textContent("#signin"))!, /no rights yet/);
      assert.equal(await page.locator("#signin").count(), 1);
    } finally {
      await browser.close();
    }
  });
});

// A PHIS with one experiment, asked by its full URI (as a PHIS page gives it) and known to the portal by its short one.
const onePhis: Phis = (c) => c.url.includes("/vuejs/user_config") ? anonymous(false)
  : c.url.includes("/ontology/name_space") ? json(200, { result: { phis: "http://phis.example/id/" } })
  : c.url.includes("nope") ? json(404, { result: { message: "Unknown experiment" } })
  : c.url.includes("/core/experiments/") ? json(200, { result: { uri: "phis:experiment/e1", name: "Barley trial" } })
  : json(200, { result: [] });

test("open from PHIS: a full URI becomes the portal's id and name; an unknown one says why", async () => {
  await withLogin(onePhis, async (base) => {
    const ask = (q: string) => nativeFetch(`${base}/api/open?${q}`, { headers: cookie(jwt("a")) });
    const found = await ask(`type=experiment&uri=${encodeURIComponent("http://phis.example/id/experiment/e1")}`);
    assert.deepEqual(await found.json(), { id: "phis:experiment/e1", type: "experiment", label: "Barley trial" });
    assert.equal((await ask("type=experiment&uri=nope")).status, 404);
    assert.equal((await ask("type=__proto__&uri=x")).status, 400);
  });
});

test("PHIS links: the address opens the item, and the item links back to its PHIS page", async () => {
  await withLogin(onePhis, async (base) => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      await context.addCookies([{ name: "opensilex-token", value: jwt("a"), url: base }]);
      const page = await context.newPage();
      await page.goto(`${base}/#browse&type=experiment&open=${encodeURIComponent("http://phis.example/id/experiment/e1")}`);
      await page.waitForSelector(".node-card >> text=Barley trial");
      assert.equal(await page.getAttribute("#openInPhis", "href"), "/app/experiment/details/phis%3Aexperiment%2Fe1");
      assert.equal(await page.getAttribute("#openInPhis", "target"), "phis");
      assert.equal(await page.locator("#goToPhis").isVisible(), true);
      await page.goto(`${base}/#browse&type=experiment&open=nope`);
      await page.waitForSelector("text=That item could not be opened.");

      // The shared account has no PHIS next to it to link to.
      process.env.PHIS_AUTH = "service";
      const shared = await (await browser.newContext()).newPage();
      await shared.goto(`${base}/#browse`);
      await shared.waitForSelector("#mainnav");
      assert.equal(await shared.locator("#goToPhis").isVisible(), false);
    } finally {
      delete process.env.PHIS_AUTH;
      await browser.close();
    }
  });
});

test("PHIS links reuse one PHIS tab, and never take over a tab that has become the portal", async () => {
  await withLogin(onePhis, async (base) => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      await context.addCookies([{ name: "opensilex-token", value: jwt("a"), url: base }]);
      const page = await context.newPage();
      await page.goto(`${base}/#overview`);
      const [phis] = await Promise.all([context.waitForEvent("page"), page.click("#goToPhis")]);
      await phis.waitForURL("**/app/");
      await phis.evaluate(() => { history.replaceState(null, "", "/app/somewhere-else"); (window as any).left = true; });
      await page.click("#goToPhis");
      await page.evaluate(() => new Promise((r) => setTimeout(r, 500)));
      assert.equal(context.pages().length, 2, "the second click goes to the same tab");
      assert.equal(await phis.evaluate(() => (window as any).left && location.pathname), "/app/somewhere-else", "as it was left");

      // The PHIS menu button turns that tab into a portal: the next click must leave it alone.
      await phis.evaluate(() => location.assign("/#import"));
      await phis.waitForSelector("#goToPhis", { state: "visible" });
      const [another] = await Promise.all([context.waitForEvent("page"), page.click("#goToPhis")]);
      await another.waitForURL("**/app/");
      assert.match(phis.url(), /#import/);
    } finally {
      await browser.close();
    }
  });
});

test("a link from PHIS into an open portal shows the item without reloading, but leaves an import review alone", async () => {
  await withLogin(onePhis, async (base) => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      await context.addCookies([{ name: "opensilex-token", value: jwt("a"), url: base }]);
      const page = await context.newPage();
      await page.goto(`${base}/#overview`);
      await page.waitForFunction(() => document.getElementById("who")!.textContent === "Person a");
      await page.evaluate(() => { (window as any).same = true; });
      const link = `browse&type=experiment&open=${encodeURIComponent("http://phis.example/id/experiment/e1")}`;
      await page.evaluate((h) => { location.hash = h; }, link);
      await page.waitForSelector(".node-card >> text=Barley trial");
      assert.equal(await page.evaluate(() => (window as any).same), true, "not reloaded");

      await page.evaluate(() => { location.hash = "import"; });
      await page.waitForFunction(() => document.body.dataset.view === "import");
      await page.evaluate("importSession = { inSetup: false }");
      await page.evaluate((h) => { location.hash = h; }, link);
      await page.evaluate(() => new Promise((r) => setTimeout(r, 500)));
      assert.equal(await page.evaluate(() => document.body.dataset.view), "import");
      assert.equal(await page.evaluate("importSession !== null"), true);
    } finally {
      await browser.close();
    }
  });
});
