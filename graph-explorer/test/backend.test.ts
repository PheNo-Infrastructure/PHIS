import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { handleRequest, _resetAuthCacheForTests } from "../src/index.ts";

// Real network calls are never made in this file — fetch is replaced per test
// so we can simulate exactly the "unexpected turns" a live OpenSILEX server
// can throw at us: auth expiry, malformed bodies, downtime.
const nativeFetch = globalThis.fetch;
// Calls to the server carry the page's write header on changes, as the page's own fetch does.
const realFetch = ((url: string, init: RequestInit = {}) => (init.method ?? "GET") === "GET" ? nativeFetch(url, init)
  : nativeFetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), "X-Graph-Explorer": "1" } })) as typeof fetch;

async function withServer(fn: (base: string) => Promise<void>) {
  const server = createServer(handleRequest);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await fn(`http://localhost:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    globalThis.fetch = nativeFetch;
    _resetAuthCacheForTests();
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("CSRF: a change without the page's write header is refused before PHIS is touched (any method, any body type); reads still work; no CORS header lets other sites read answers", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/organisations")) return jsonResponse(200, { result: [] });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const forged = [
      // What a hidden form on another site can send: a simple POST with a text/plain or form body.
      { path: "/api/create", init: { method: "POST", headers: { "Content-Type": "text/plain" }, body: '{"type":"organization","name":"x"}' } },
      { path: "/api/link", init: { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "a=b" } },
      { path: "/api/import/run", init: { method: "POST", body: "PK" } },
      { path: "/api/node?type=organization&id=x", init: { method: "DELETE" } },
      { path: "/api/node/delete-fix?type=scientific_object&id=x", init: { method: "DELETE" } },
      { path: "/api/node", init: { method: "PUT", body: "{}" } },
    ];
    for (const f of forged) {
      const res = await nativeFetch(`${base}${f.path}`, f.init);
      assert.equal(res.status, 403, f.path);
      assert.equal((await res.json()).error, "Changes are only accepted from the Graph Explorer page itself.");
    }
    assert.deepEqual(calls, [], "nothing reached PHIS");
    const read = await nativeFetch(`${base}/api/organizations`);
    assert.equal(read.status, 200, "reads need no header");
    assert.equal(read.headers.get("access-control-allow-origin"), null);
  });
});

test("GET /api/organizations returns 200 with mapped items on a normal response", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok-1" } });
      if (url.includes("/core/organisations")) {
        return jsonResponse(200, { result: [{ uri: "u1", name: "Org One" }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/organizations`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, [{ id: "u1", type: "organization", label: "Org One" }]);
  });
});

test("a 401 on first use triggers one retry authentication, then succeeds", async () => {
  await withServer(async (base) => {
    let authCalls = 0;
    let orgCalls = 0;
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) {
        authCalls++;
        return jsonResponse(200, { result: { token: `tok-${authCalls}` } });
      }
      if (url.includes("/core/organisations")) {
        orgCalls++;
        if (orgCalls === 1) return jsonResponse(401, { result: { message: "expired" } });
        return jsonResponse(200, { result: [{ uri: "u1", name: "Org One" }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/organizations`);
    assert.equal(res.status, 200);
    // token starts null, so the initial call authenticates once, then the 401 forces a second
    // (retry) authentication — two auth calls total, not one.
    assert.equal(authCalls, 2);
    assert.equal(orgCalls, 2);
  });
});

test("persistent 401 (bad credentials) surfaces as 502, never hangs or retries forever", async () => {
  await withServer(async (base) => {
    let orgCalls = 0;
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/organisations")) {
        orgCalls++;
        return jsonResponse(401, { result: { message: "still expired" } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/organizations`);
    assert.equal(res.status, 502);
    assert.equal(orgCalls, 2); // one initial attempt + exactly one retry, no infinite loop
  });
});

test("malformed response body (missing 'result') surfaces as 502, not a crash", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/organisations")) return jsonResponse(200, { unexpected: "shape" });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/organizations`);
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.match(body.error, /did not contain a result list/);
  });
});

test("OpenSILEX server unreachable (network error) surfaces as 502", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/organizations`);
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.match(body.error, /ECONNREFUSED/);
  });
});

test("auth endpoint returning non-ok status surfaces as 502", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(403, { result: { message: "bad creds" } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/experiments`);
    assert.equal(res.status, 502);
  });
});

test("GET / serves the mockup HTML", async () => {
  await withServer(async (base) => {
    const res = await realFetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    const text = await res.text();
    assert.match(text, /<title>PHIS Data Portal<\/title>/);
    assert.match(text, /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,/, "the PheNo leaf is the tab icon");
  });
});

test("unknown route returns 404", async () => {
  await withServer(async (base) => {
    const res = await realFetch(`${base}/nope`);
    assert.equal(res.status, 404);
  });
});

test("POST /api/create rejects a missing type/name/links", async () => {
  await withServer(async (base) => {
    const res = await realFetch(`${base}/api/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
  });
});

test("POST /api/create rejects a type with no creation config", async () => {
  await withServer(async (base) => {
    const res = await realFetch(`${base}/api/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "account", name: "x", links: [] }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /not implemented/);
  });
});

test("POST /api/create rejects a link selection that isn't a valid adjacency for the type", async () => {
  // facility is not adjacent to project (see adjacency.js ADJACENT.facility), so this must be
  // rejected server-side even though it never reaches OpenSILEX — same rule the "+ New" menu
  // itself used to offer the type in the first place, enforced again so the API can't be
  // driven into creating an orphan by a client that skips the UI's own check.
  await withServer(async (base) => {
    const res = await realFetch(`${base}/api/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "facility", name: "x", links: [{ type: "project", id: "u1" }] }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /not a valid link target/);
  });
});

test("POST /api/create builds the CreationDTO payload, groups same-type links into one array (N:N), and returns the created node", async () => {
  await withServer(async (base) => {
    let capturedBody: unknown = null;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/facilities") && init?.method === "POST") {
        capturedBody = JSON.parse(String(init.body));
        return jsonResponse(201, { result: "phis:id/facility/new-one" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "facility",
        name: "New Facility",
        // Two organizations selected at once — a facility can belong to more than one
        // (N:N), so both must land in the same "organizations" array, not overwrite each other.
        links: [
          { type: "organization", id: "org-1" },
          { type: "organization", id: "org-2" },
        ],
      }),
    });

    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { id: "phis:id/facility/new-one", type: "facility", label: "New Facility" });
    assert.deepEqual(capturedBody, { name: "New Facility", organizations: ["org-1", "org-2"] });
  });
});

test("GET /api/factors: each factor carries the experiment it belongs to (two factors can share a name)", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/experiments/factors")) return jsonResponse(200, { result: [
        { uri: "phis:id/factor/a", name: "Treatment", experiment: "phis:id/experiment/e1" },
        { uri: "phis:id/factor/b", name: "Treatment", experiment: "phis:id/experiment/e2" },
        { uri: "phis:id/factor/c", name: "Alone" },
      ] });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const rows = await (await realFetch(`${base}/api/factors`)).json();
    assert.deepEqual(rows, [
      { id: "phis:id/factor/a", type: "factor", label: "Treatment", scope: "phis:id/experiment/e1" },
      { id: "phis:id/factor/b", type: "factor", label: "Treatment", scope: "phis:id/experiment/e2" },
      { id: "phis:id/factor/c", type: "factor", label: "Alone" },
    ]);
  });
});

test("GET /api/scientific-objects: each object says which experiments it is in (one scan per experiment, one after another)", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      calls.push(url.replace(/^.*?\/core/, "/core"));
      if (url.includes("/core/experiments?")) return jsonResponse(200, { result: [{ uri: "exp:e1", name: "E1" }, { uri: "exp:e2", name: "E2" }] });
      if (url.includes("experiment=exp%3Ae1")) return jsonResponse(200, { result: [{ uri: "so:o1", name: "P1" }] });
      if (url.includes("experiment=exp%3Ae2")) return jsonResponse(200, { result: [{ uri: "so:o1", name: "P1" }, { uri: "so:o2", name: "P2" }] });
      if (url.includes("/core/scientific_objects?page_size=500")) return jsonResponse(200, { result: [{ uri: "so:o1", name: "P1" }, { uri: "so:o2", name: "P2" }, { uri: "so:o3", name: "P3" }] });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const rows = await (await realFetch(`${base}/api/scientific-objects`)).json();
    assert.deepEqual(rows, [
      { id: "so:o1", type: "scientific_object", label: "P1", scope: ["exp:e1", "exp:e2"] },
      { id: "so:o2", type: "scientific_object", label: "P2", scope: ["exp:e2"] },
      { id: "so:o3", type: "scientific_object", label: "P3" },
    ]);
    assert.equal(calls.filter((c) => c.includes("?experiment=") || c.includes("&experiment=")).length, 2, "one scan per experiment");
  });
});

test("POST /api/create trims the name: a stray space must not make a second, look-alike resource", async () => {
  await withServer(async (base) => {
    let capturedBody: any = null;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/facilities") && init?.method === "POST") { capturedBody = JSON.parse(String(init.body)); return jsonResponse(201, { result: "phis:id/facility/trim" }); }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const res = await realFetch(`${base}/api/create`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "facility", name: "  Spaced Facility ", links: [] }) });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).label, "Spaced Facility");
    assert.equal(capturedBody.name, "Spaced Facility");
  });
});

test("POST /api/create with no links at all creates a standalone node — clusters have to start somewhere", async () => {
  await withServer(async (base) => {
    let capturedBody: unknown = null;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/facilities") && init?.method === "POST") {
        capturedBody = JSON.parse(String(init.body));
        return jsonResponse(201, { result: "phis:id/facility/lonely-one" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "facility", name: "Standalone Facility" }),
    });

    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { id: "phis:id/facility/lonely-one", type: "facility", label: "Standalone Facility" });
    assert.deepEqual(capturedBody, { name: "Standalone Facility" });
  });
});

test("POST /api/create experiment: requires objective/start_date, sends only declared fields, refuses a not-yet-wired link type", async () => {
  await withServer(async (base) => {
    let posted: any = null;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.endsWith("/core/experiments") && init?.method === "POST") {
        posted = JSON.parse(String(init.body));
        return jsonResponse(201, { result: "phis:id/experiment/new" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const create = (body: unknown) =>
      realFetch(`${base}/api/create`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    const missing = await create({ type: "experiment", name: "E", fields: { objective: "o" } });
    assert.equal(missing.status, 400);
    assert.match((await missing.json()).error, /Start date is required/);

    const viaGermplasm = await create({ type: "scientific_object", name: "P", links: [{ type: "germplasm", id: "g1" }], fields: { rdf_type: "vocabulary:Plant" } });
    assert.equal(viaGermplasm.status, 400);
    assert.match((await viaGermplasm.json()).error, /germplasm isn't supported yet/);
    assert.equal(posted, null, "neither refusal may reach OpenSILEX");

    const ok = await create({
      type: "experiment", name: "E", links: [{ type: "organization", id: "org-1" }, { type: "facility", id: "fac-1" }],
      fields: { objective: "o", start_date: "2026-10-01", end_date: "", is_public: true },
    });
    assert.equal(ok.status, 201);
    assert.deepEqual(posted, { name: "E", objective: "o", start_date: "2026-10-01", organisations: ["org-1"], facilities: ["fac-1"] });
  });
});

test("POST /api/create project from experiments: POSTs the project, then PUTs each experiment with it added (linkedFrom); a failed PUT is a warning on the 201", async () => {
  await withServer(async (base) => {
    let posted: any = null;
    const puts: any[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.endsWith("/core/projects") && init?.method === "POST") {
        posted = JSON.parse(String(init.body));
        return jsonResponse(201, { result: "phis:id/project/new" });
      }
      if (url.includes("/core/experiments/")) {
        const id = decodeURIComponent(url.split("/core/experiments/")[1]);
        if (id === "exp-gone") return jsonResponse(404, { result: { message: "URI not found" } });
        return jsonResponse(200, { result: { uri: id, name: "E", objective: "o", projects: [{ uri: "p-old", name: "Old" }] } });
      }
      if (url.endsWith("/core/experiments") && init?.method === "PUT") {
        puts.push(JSON.parse(String(init.body)));
        return jsonResponse(200, { result: "ok" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const res = await realFetch(`${base}/api/create`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "project", name: "P", links: [{ type: "experiment", id: "exp-1" }, { type: "experiment", id: "exp-gone" }], fields: { start_date: "2026-01-01" } }),
    });
    assert.equal(res.status, 201);
    assert.deepEqual(posted, { name: "P", start_date: "2026-01-01" }, "a project's DTO has no experiment field");
    assert.equal(puts.length, 1);
    assert.equal(puts[0].uri, "exp-1");
    assert.equal(puts[0].objective, "o", "full-replace PUT keeps the experiment's other fields");
    assert.deepEqual(puts[0].projects, ["p-old", "phis:id/project/new"]);
    assert.match((await res.json()).warning, /not linked to 1 of 2 — exp-gone/);
  });
});

test("POST /api/create returns the id PREFIXED (phis:id/...) like every list does, not the full uri OpenSILEX's POST returns", async () => {
  // Otherwise a node created this session and later reached via a relation chip exists under
  // two ids in the frontend, and deleting one leaves the other listed until a reload.
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) {
        return jsonResponse(200, { result: { "phis-orga": "https://phis.pheno.no/set/organization#", phis: "https://phis.pheno.no/" } });
      }
      if (url.includes("/core/facilities") && init?.method === "POST") {
        return jsonResponse(201, { result: "https://phis.pheno.no/id/organization/facility.new" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "facility", name: "New" }),
    });

    assert.equal(res.status, 201);
    assert.equal((await res.json()).id, "phis:id/organization/facility.new");
  });
});

test("experiment: node-detail maps {uri,name} AND bare-uri refs and advertises its actions; linking a facility keeps every other field (incl. bare-uri supervisors)", async () => {
  await withServer(async (base) => {
    const writes: string[] = [];
    let putBody: any = null;
    const dto = {
      uri: "exp-1", name: "E", objective: "obj", start_date: "2026-01-01", species: ["sp-1"], is_public: true,
      organisations: [{ uri: "org-1", name: "NMBU" }], facilities: [], projects: [{ uri: "prj-1", name: "P" }],
      scientific_supervisors: ["https://orcid.org/0000-1"], technical_supervisors: [], factors: ["fac-lvl-1"], groups: [],
    };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.endsWith("/core/experiments") && init?.method === "PUT") { putBody = JSON.parse(String(init.body)); return jsonResponse(200, { result: "exp-1" }); }
      if (init?.method && init.method !== "GET") { writes.push(`${init.method} ${url}`); return jsonResponse(200, { result: "x" }); }
      if (url.includes("/exp-1/species")) return jsonResponse(200, { result: [] });
      if (url.includes("/exp-1/factors")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/experiments/exp-1")) return jsonResponse(200, { result: dto });
      if (url.includes("/core/scientific_objects?experiment=")) return jsonResponse(200, { result: [] });
      if (url.includes("/security/persons?")) return jsonResponse(200, { result: [{ uri: "https://orcid.org/0000-1", first_name: "Ann", last_name: "Lee" }] });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const detail = await (await realFetch(`${base}/api/node-detail?type=experiment&id=exp-1`)).json();
    assert.deepEqual(detail.actions, ["rename", "delete", "link"]);
    assert.equal(detail.deleteRemovesLinks, true);
    assert.deepEqual(detail.relations.find((r: any) => r.label === "Scientific supervisors").items, [
      { id: "https://orcid.org/0000-1", type: "person", label: "Ann Lee" },
    ], "a bare-uri supervisor is named from the persons list; the id stays the uri");

    const link = await realFetch(`${base}/api/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ type: "experiment", id: "exp-1" }, { type: "facility", id: "fac-9" }] }),
    });
    assert.equal(link.status, 200);
    assert.deepEqual(putBody, {
      uri: "exp-1", name: "E", objective: "obj", start_date: "2026-01-01", species: ["sp-1"], is_public: true, groups: [],
      organisations: ["org-1"], facilities: ["fac-9"], projects: ["prj-1"],
      scientific_supervisors: ["https://orcid.org/0000-1"], technical_supervisors: [], factors: ["fac-lvl-1"],
    });
    assert.deepEqual(writes, []);
  });
});

test("DELETE experiment: refused (409, nothing deleted) while it holds scientific objects; goes through once empty", async () => {
  await withServer(async (base) => {
    let sos = [{ uri: "so-1", name: "Plant 1" }];
    const deletes: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (init?.method === "DELETE") { deletes.push(url); return jsonResponse(200, { result: "ok" }); }
      if (url.includes("/core/scientific_objects?experiment=")) return jsonResponse(200, { result: sos });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (url.endsWith("/core/experiments/exp-1/factors")) return jsonResponse(200, { result: [] });
      if (url.endsWith("/core/experiments/exp-1")) return jsonResponse(200, { result: { uri: "exp-1", name: "Trial", factors: [] } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const blocked = await realFetch(`${base}/api/node?type=experiment&id=exp-1`, { method: "DELETE" });
    assert.equal(blocked.status, 409);
    assert.match((await blocked.json()).error, /Plant 1 is still in it \(scientific objects\)\. Remove it first/);
    assert.deepEqual(deletes, [], "a blocked delete must never reach OpenSILEX");

    sos = [];
    const ok = await realFetch(`${base}/api/node?type=experiment&id=exp-1`, { method: "DELETE" });
    assert.equal(ok.status, 200);
    assert.equal(deletes.length, 1);
    assert.match(deletes[0], /\/core\/experiments\/exp-1$/);
  });
});

test("experiment node-detail appends a 'Scientific objects' group from the SO-by-experiment query (read-only, no field)", async () => {
  await withServer(async (base) => {
    let queried = "";
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/exp-1/species")) return jsonResponse(200, { result: [] });
      if (url.includes("/exp-1/factors")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/experiments/exp-1")) return jsonResponse(200, { result: { uri: "exp-1", name: "E", organisations: [] } });
      if (url.includes("/core/scientific_objects?experiment=")) {
        queried = url;
        return jsonResponse(200, { result: [{ uri: "so-1", name: "Plant 1" }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const detail = await (await realFetch(`${base}/api/node-detail?type=experiment&id=exp-1`)).json();
    assert.match(queried, /experiment=exp-1/);
    assert.deepEqual(detail.relations, [{ label: "Scientific objects", field: "scientific_object", blocksDelete: true, items: [{ id: "so-1", type: "scientific_object", label: "Plant 1" }] }]);
  });
});

test("germplasm node-detail: single-uri species labelled from species_name, members minus itself (full vs prefixed uri); rename, delete and link", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (url.includes("/core/germplasm?species=")) {
        return jsonResponse(200, { result: [{ uri: "https://phis.pheno.no/id/sp", name: "Barley" }, { uri: "https://phis.pheno.no/id/acc", name: "A1" }] });
      }
      if (url.includes("/experiments?")) return jsonResponse(200, { result: [{ uri: "exp-1", name: "E" }] });
      if (url.includes("/core/germplasm_group/search")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/germplasm/")) {
        return jsonResponse(200, { result: { uri: "phis:id/sp", name: "Barley", rdf_type_name: "Species", species: "phis:id/parent", species_name: "Parent", variety: null } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const detail = await (await realFetch(`${base}/api/node-detail?type=germplasm&id=phis:id/sp`)).json();
    assert.deepEqual(detail.actions, ["rename", "delete", "link"]);
    assert.deepEqual(detail.relations, [
      { label: "Species", items: [{ id: "phis:id/parent", type: "germplasm", label: "Parent", kind: "species" }] },
      { label: "Varieties and accessions", items: [{ id: "phis:id/acc", type: "germplasm", label: "A1" }] },
      { label: "Experiments", items: [{ id: "exp-1", type: "experiment", label: "E" }] },
      { label: "In germplasm groups", items: [], emptyText: "In no germplasm group." },
    ]);
  });
});

test("visibility: node-detail says isPublic for germplasm; PUT isPublic keeps the germplasm's own species/variety; refused for types without the flag", async () => {
  await withServer(async (base) => {
    let putBody: any = null;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.endsWith("/core/germplasm") && init?.method === "PUT") { putBody = JSON.parse(String(init.body)); return jsonResponse(200, { result: "g-1" }); }
      if (url.includes("/core/germplasm?species=") || url.includes("/experiments?") || url.includes("/core/germplasm_group/search")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/germplasm/")) {
        return jsonResponse(200, { result: { uri: "g-1", name: "Tiril", rdf_type: "vocabulary:Variety", species: "sp-1", species_name: "Barley", variety: null, is_public: false, groups: [] } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const detail = await (await realFetch(`${base}/api/node-detail?type=germplasm&id=g-1`)).json();
    assert.equal(detail.isPublic, false);

    const put = (body: unknown) => realFetch(`${base}/api/node`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await put({ type: "germplasm", id: "g-1", isPublic: true })).status, 200);
    assert.deepEqual(putBody, { uri: "g-1", name: "Tiril", rdf_type: "vocabulary:Variety", species: "sp-1", species_name: "Barley", variety: null, is_public: true, groups: [] });

    putBody = null;
    assert.equal((await put({ type: "facility", id: "f-1", isPublic: true })).status, 400);
    assert.equal((await put({ type: "germplasm", id: "g-1", isPublic: "yes" })).status, 400);
    assert.equal(putBody, null);
  });
});

test("GET /api/germplasm: ids and species parents compacted to one form; an unknown parent is dropped, not hidden under", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (url.includes("/core/germplasm?")) {
        return jsonResponse(200, { result: [
          { uri: "https://phis.pheno.no/id/sp", name: "Barley", species: null },
          { uri: "https://phis.pheno.no/id/v1", name: "Annika", species: "phis:id/sp" },
          { uri: "https://phis.pheno.no/id/a1", name: "A1", species: "https://phis.pheno.no/id/sp" },
          { uri: "https://phis.pheno.no/id/a2", name: "A2", species: "phis:id/gone" },
        ] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const rows = await (await realFetch(`${base}/api/germplasm`)).json();
    assert.deepEqual(rows, [
      { id: "phis:id/sp", type: "germplasm", label: "Barley" },
      { id: "phis:id/v1", type: "germplasm", label: "Annika", parent: "phis:id/sp" },
      { id: "phis:id/a1", type: "germplasm", label: "A1", parent: "phis:id/sp" },
      { id: "phis:id/a2", type: "germplasm", label: "A2" },
    ]);
  });
});

test("POST /api/create scientific_object: one POST per experiment (same uri for the copies), rdf_type required; a failed copy is a warning on a 201, not a failed create", async () => {
  await withServer(async (base) => {
    const posts: any[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.endsWith("/core/scientific_objects") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        posts.push(body);
        if (body.experiment === "exp-clash") return jsonResponse(400, { result: { message: "Object name <P1> must be unique onto the graph" } });
        return jsonResponse(201, { result: "phis:id/so/new" });
      }
      // The extra copy goes through the shared SO<->experiment link: its current experiments,
      // then the global copy's name/type.
      if (url.endsWith("/experiments")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/scientific_objects/")) return jsonResponse(200, { result: { uri: "phis:id/so/new", name: "P1", rdf_type: "vocabulary:Plant" } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const create = (body: unknown) =>
      realFetch(`${base}/api/create`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    const noType = await create({ type: "scientific_object", name: "P1", links: [{ type: "experiment", id: "exp-1" }] });
    assert.equal(noType.status, 400);
    assert.equal(posts.length, 0);

    const two = await create({ type: "scientific_object", name: "P1", links: [{ type: "experiment", id: "exp-1" }, { type: "experiment", id: "exp-2" }], fields: { rdf_type: "vocabulary:Plant" } });
    assert.equal(two.status, 201);
    assert.equal((await two.json()).warning, undefined);
    assert.deepEqual(posts, [
      { name: "P1", rdf_type: "vocabulary:Plant", experiment: "exp-1" },
      { name: "P1", rdf_type: "vocabulary:Plant", experiment: "exp-2", uri: "phis:id/so/new" },
    ]);

    posts.length = 0;
    const clash = await create({ type: "scientific_object", name: "P1", links: [{ type: "experiment", id: "exp-1" }, { type: "experiment", id: "exp-clash" }], fields: { rdf_type: "vocabulary:Plant" } });
    assert.equal(clash.status, 201, "the object exists in exp-1 — not a failed create");
    assert.match((await clash.json()).warning, /not linked to 1 of 2 — exp-clash: .*unique/);
  });
});

test("the page's '+ New' rule never offers a link /api/create would refuse", async () => {
  // Mirrors the check in the page's "+ New" menu: a link is offered if the new type's DTO holds
  // it, or both types are linkable and distinct (then /api/create links it after the POST).
  const { ADJACENT, creatableTypesFor } = await import("../src/adjacency.js");
  const { CREATABLE } = await import("../src/creation.js");
  const { NODE_TYPES, allows, resolveLink } = await import("../src/node-types.ts");
  const linkable = new Set(Object.keys(NODE_TYPES).filter((t) => allows(NODE_TYPES[t], "link")));
  for (const v of Object.keys(ADJACENT)) {
    for (const t of creatableTypesFor([v])) {
      if (!(t in CREATABLE)) continue;
      if (CREATABLE[t].fromOnly && !CREATABLE[t].fromOnly.includes(v)) continue; // the page greys it out (a person needs a role first)
      const inExperimentOnly = NODE_TYPES[t]?.inExperiment?.byType[v] || NODE_TYPES[v]?.inExperiment?.byType[t];
      const offered = CREATABLE[t].linkFields[v] || (v !== t && linkable.has(t) && linkable.has(v) && !inExperimentOnly);
      if (offered) assert.ok(CREATABLE[t].linkFields[v] || resolveLink(t, v), `${v} -> new ${t} is offered but can't be linked`);
    }
  }
});

test("scientific object: detail lists its REAL experiments (unlinkable, with its name in each) + class name; DELETE removes each experiment copy, then the global copy", async () => {
  await withServer(async (base) => {
    const deletes: string[] = [];
    let puts = 0;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/data/count")) return jsonResponse(200, { result: 0 }); // no measured values
      if (url.includes("&parent=")) return jsonResponse(200, { result: [] }); // no children
      if (init?.method === "DELETE") { deletes.push(url); return jsonResponse(200, { result: "ok" }); }
      if (init?.method === "PUT") { puts++; return jsonResponse(200, { result: "x" }); }
      if (url.includes("/experiments")) {
        return jsonResponse(200, { result: [
          { uri: "so-1", name: "P1", experiment: "exp-1", experiment_name: "Trial A" },
          { uri: "so-1", name: "P1", experiment: "phis:set/scientific-object", experiment_name: null },
        ] });
      }
      if (url.includes("/core/scientific_objects/so-1")) return jsonResponse(200, { result: { uri: "so-1", name: "P1", rdf_type: "vocabulary:Plant", rdf_type_name: "plant", relations: [] } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const detail = await (await realFetch(`${base}/api/node-detail?type=scientific_object&id=so-1`)).json();
    assert.deepEqual(detail, {
      uri: "so-1",
      typeName: "plant",
      actions: ["rename", "delete", "link"],
      deleteRemovesLinks: true,
      relations: [{ label: "In experiments", field: "experiment", items: [{ id: "exp-1", label: "Trial A", name: "P1", type: "experiment", groups: [{ label: "Germplasm", field: "hasGermplasm", type: "germplasm", addable: true, items: [] }, { label: "Part of", field: "isPartOf", type: "scientific_object", items: [] }, { label: "Contains", field: "contains", type: "scientific_object", items: [] }, { label: "Factor levels", field: "hasFactorLevel", type: "factor_level", items: [] }] }] }],
    });
    const del = await realFetch(`${base}/api/node?type=scientific_object&id=so-1`, { method: "DELETE" });
    assert.equal(del.status, 200);
    assert.equal(puts, 0);
    assert.equal(deletes.length, 2);
    assert.match(deletes[0], /scientific_objects\/so-1\?experiment=exp-1$/, "experiment copy first");
    assert.match(deletes[1], /scientific_objects\/so-1$/, "then the global copy");
  });
});

// Probed 2026-10-02: each copy has its own name; renaming one leaves the others alone.
test("scientific object rename: only the copy in the given experiment (relations sent back), its only experiment (+ the global copy) when it has one, the global copy when in none; several ask; a name taken in that experiment is refused", async () => {
  await withServer(async (base) => {
    const puts: Record<string, unknown>[] = [];
    let experimentsOf: Record<string, unknown>[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (init?.method === "PUT") { puts.push(JSON.parse(String(init.body))); return jsonResponse(200, { result: "so-1" }); }
      if (url.includes("/so-1/experiments")) return jsonResponse(200, { result: experimentsOf });
      // The taken-name check: exp-b already has a "P9".
      if (url.includes("&name=")) return jsonResponse(200, { result: url.includes("exp-b") && /p9/i.test(decodeURIComponent(url)) ? [{ uri: "so-9", name: "P9" }] : [] });
      if (url.includes("/core/scientific_objects/so-1")) {
        const exp = new URL(url).searchParams.get("experiment");
        return jsonResponse(200, { result: { uri: "so-1", name: exp ? `P1 in ${exp}` : "P1", rdf_type: "vocabulary:Plant", relations: exp ? [{ property: "vocabulary:isPartOf", value: "so-0", inverse: false }] : [] } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const nodePut = (b: string, body: unknown) => realFetch(`${b}/api/node`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const A = { experiment: "exp-a", experiment_name: "Trial A", name: "P1" };
    const B = { experiment: "exp-b", experiment_name: "Trial B", name: "P1" };

    experimentsOf = [A, B];
    const inB = await nodePut(base, { type: "scientific_object", id: "so-1", name: " P2 ", experiment: "exp-b" });
    assert.equal(inB.status, 200, await inB.clone().text());
    assert.equal((await inB.json()).label, "P2");
    assert.deepEqual(puts.pop(), { uri: "so-1", name: "P2", rdf_type: "vocabulary:Plant", experiment: "exp-b", relations: [{ property: "vocabulary:isPartOf", value: "so-0", inverse: false }] });

    const several = await nodePut(base, { type: "scientific_object", id: "so-1", name: "P2" });
    assert.equal(several.status, 400);
    assert.match((await several.json()).error, /own name in each of its experiments \(Trial A, Trial B\)/);

    const taken = await nodePut(base, { type: "scientific_object", id: "so-1", name: "p9", experiment: "exp-b" });
    assert.equal(taken.status, 400);
    assert.match((await taken.json()).error, /already a scientific object in Trial B named "P9"/);

    const elsewhere = await nodePut(base, { type: "scientific_object", id: "so-1", name: "P2", experiment: "exp-z" });
    assert.equal(elsewhere.status, 400);
    assert.equal(puts.length, 0, "refusals write nothing");

    experimentsOf = [A];
    assert.equal((await nodePut(base, { type: "scientific_object", id: "so-1", name: "P3" })).status, 200);
    assert.deepEqual(puts.splice(0).map((p) => [p.name, p.experiment]), [["P3", "exp-a"], ["P3", undefined]], "its one experiment, and the global copy with it (search reads global names)");
    assert.equal((await nodePut(base, { type: "scientific_object", id: "so-1", name: "P5", experiment: "exp-a" })).status, 200);
    assert.equal(puts.splice(0).length, 2, "the same from the box");

    experimentsOf = [{ experiment: "phis:set/scientific-object", experiment_name: null, name: "P1" }];
    assert.equal((await nodePut(base, { type: "scientific_object", id: "so-1", name: "P4" })).status, 200);
    const global = puts.pop()!;
    assert.equal(global.name, "P4");
    assert.ok(!("experiment" in global), "the global copy");
  });
});

test("scientific object: germplasm and parent are read from EACH experiment copy (not the global one), named in one call per row", async () => {
  await withServer(async (base) => {
    const named: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/data/count")) return jsonResponse(200, { result: 0 }); // no measured values
      if (url.includes("&parent=")) return jsonResponse(200, { result: [] }); // no children
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (url.includes("/so-1/experiments")) {
        return jsonResponse(200, { result: [
          { experiment: "exp-a", experiment_name: "Barley 2025" },
          { experiment: "exp-b", experiment_name: "Barley 2026" },
        ] });
      }
      if (url.includes("/by_uris")) {
        const uris = JSON.parse(String(init?.body)) as string[];
        named.push(`${url.includes("germplasm") ? "germplasm" : "so"}:${uris.join(",")}`);
        const names: Record<string, string> = { "phis:id/annika": "Annika", "phis:id/arild": "Arild", "phis:id/block-a": "Block A" };
        return jsonResponse(200, { result: uris.map((u) => ({ uri: u.replace("phis:", "https://phis.pheno.no/"), name: names[u] })) });
      }
      if (url.includes("so-1?experiment=exp-a")) {
        return jsonResponse(200, { result: { uri: "so-1", name: "Plot 1", relations: [{ property: "vocabulary:hasGermplasm", value: "phis:id/annika" }] } });
      }
      if (url.includes("so-1?experiment=exp-b")) {
        return jsonResponse(200, { result: { uri: "so-1", name: "Plot 1", relations: [
          { property: "http://www.opensilex.org/vocabulary/oeso#hasGermplasm", value: "phis:id/arild" },
          { property: "vocabulary:hasGermplasm", value: "phis:id/annika" },
          { property: "vocabulary:isPartOf", value: "phis:id/block-a" },
        ] } });
      }
      if (url.includes("/core/scientific_objects/so-1")) return jsonResponse(200, { result: { uri: "so-1", name: "Plot 1", relations: [] } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const detail = await (await realFetch(`${base}/api/node-detail?type=scientific_object&id=so-1`)).json();
    const g = (id: string, label: string) => ({ id, type: "germplasm", label });
    assert.deepEqual(detail.relations, [{ label: "In experiments", field: "experiment", lazyBoxes: true, items: [
      { id: "exp-a", type: "experiment", label: "Barley 2025", groups: [{ label: "Germplasm", field: "hasGermplasm", type: "germplasm", addable: true, items: [g("phis:id/annika", "Annika")] }, { label: "Part of", field: "isPartOf", type: "scientific_object", items: [] }, { label: "Contains", field: "contains", type: "scientific_object", items: [] }, { label: "Factor levels", field: "hasFactorLevel", type: "factor_level", items: [] }] },
      { id: "exp-b", type: "experiment", label: "Barley 2026" }, // several experiments: only the first box is read with the page
    ] }]);
    assert.deepEqual(named.sort(), ["germplasm:phis:id/annika"], "the other experiment's boxes cost nothing yet");
    // Opening it reads its box.
    const boxes = await (await realFetch(`${base}/api/node-detail/boxes?type=scientific_object&id=so-1&item=exp-b`)).json();
    assert.deepEqual(boxes.groups, [
      { label: "Germplasm", field: "hasGermplasm", type: "germplasm", addable: true, items: [g("phis:id/arild", "Arild"), g("phis:id/annika", "Annika")] },
      { label: "Part of", field: "isPartOf", type: "scientific_object", items: [{ id: "phis:id/block-a", type: "scientific_object", label: "Block A" }] },
      { label: "Contains", field: "contains", type: "scientific_object", items: [] },
      { label: "Factor levels", field: "hasFactorLevel", type: "factor_level", items: [] },
    ]);
    assert.deepEqual(named.sort(), ["germplasm:phis:id/annika", "germplasm:phis:id/arild,phis:id/annika", "so:phis:id/block-a"]);
    assert.equal((await realFetch(`${base}/api/node-detail/boxes?type=factor&id=x&item=y`)).status, 400, "only a type with boxes has them");
  });
});

test("PUT /api/node with an experiment: germplasm add/remove rewrites ONLY that copy, keeps every other relation, dedupes, never sends geometry", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    let rels: { property: string; value: string; inverse: boolean }[] = [
      { property: "vocabulary:isPartOf", value: "phis:id/block-a", inverse: false },
      { property: "vocabulary:hasGermplasm", value: "phis:id/annika", inverse: false },
    ];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (init?.method === "PUT") { const b = JSON.parse(String(init.body)); puts.push(b); rels = b.relations; return jsonResponse(200, { result: "so-1" }); }
      if (url.includes("&parent=")) return jsonResponse(200, { result: [] });
      if (url.includes("so-1?experiment=exp-b")) {
        return jsonResponse(200, { result: { uri: "so-1", name: "Plot 1", rdf_type: "vocabulary:Plot", geometry: { type: "Point" }, factor_level: [], relations: rels } });
      }
      if (url.includes("/so-1/experiments")) return jsonResponse(200, { result: [{ experiment: "exp-b", experiment_name: "Barley 2026" }] });
      if (url.includes("/by_uris")) return jsonResponse(200, { result: (JSON.parse(String(init?.body)) as string[]).map((u) => ({ uri: u, name: u.split("/").pop() })) });
      if (url.includes("/core/scientific_objects/so-1")) return jsonResponse(200, { result: { uri: "so-1", name: "Plot 1", relations: [] } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const put = (body: unknown) => realFetch(`${base}/api/node`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    const added = await put({ type: "scientific_object", id: "so-1", experiment: "exp-b", link: { field: "hasGermplasm", uris: ["https://phis.pheno.no/id/annika", "phis:id/arild"] } });
    assert.equal(added.status, 200);
    assert.deepEqual(puts[0], {
      uri: "so-1", name: "Plot 1", rdf_type: "vocabulary:Plot", experiment: "exp-b",
      relations: [
        { property: "vocabulary:isPartOf", value: "phis:id/block-a", inverse: false },
        { property: "vocabulary:hasGermplasm", value: "phis:id/annika", inverse: false },
        { property: "vocabulary:hasGermplasm", value: "phis:id/arild", inverse: false },
      ],
    }, "annika already there (full vs prefixed uri) is not added twice; parent kept; no geometry");
    const box = (await added.json()).relations[0].items[0];
    assert.deepEqual(box.groups[0].items.map((i: any) => i.id), ["phis:id/annika", "phis:id/arild"]);

    await put({ type: "scientific_object", id: "so-1", experiment: "exp-b", unlink: { field: "hasGermplasm", uri: "https://phis.pheno.no/id/annika" } });
    assert.deepEqual(puts[1].relations.map((r: any) => r.value), ["phis:id/block-a", "phis:id/arild"]);

    const partOf = await put({ type: "scientific_object", id: "so-1", experiment: "exp-b", link: { field: "isPartOf", uris: ["phis:id/block-b"] } });
    assert.equal(partOf.status, 200);
    assert.deepEqual(puts[2].relations.map((r: any) => r.value), ["phis:id/arild", "phis:id/block-b"], "one parent: block-a replaced, germplasm kept");

    const bad = await put({ type: "scientific_object", id: "so-1", experiment: "exp-b", link: { field: "hasNothing", uris: ["x"] } });
    assert.equal(bad.status, 400, "only the per-experiment rows can be written");
    assert.equal(puts.length, 3);
  });
});

test("scientific object: factor levels show per experiment as selectable levels ('Replicate: 2'), removable, and a germplasm edit sends them back", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    const rels = [{ property: "vocabulary:hasFactorLevel", value: "https://phis.pheno.no/id/factor/rep.2", inverse: false }];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/data/count")) return jsonResponse(200, { result: 0 }); // no measured values
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (init?.method === "PUT") { puts.push(JSON.parse(String(init.body))); return jsonResponse(200, { result: "so-1" }); }
      if (url.includes("&parent=")) return jsonResponse(200, { result: [] });
      if (url.includes("/experiments/exp-b/factors")) {
        return jsonResponse(200, { result: [{ uri: "https://phis.pheno.no/id/factor/rep", name: "Replicate", levels: [{ uri: "https://phis.pheno.no/id/factor/rep.1", name: "1" }, { uri: "https://phis.pheno.no/id/factor/rep.2", name: "2" }] }] });
      }
      if (url.endsWith("/core/experiments/exp-b")) return jsonResponse(200, { result: { uri: "exp-b", name: "Barley 2026", factors: ["https://phis.pheno.no/id/factor/rep"] } });
      if (url.includes("so-1?experiment=exp-b")) return jsonResponse(200, { result: { uri: "so-1", name: "P", rdf_type: "vocabulary:Plot", factor_level: null, relations: rels } });
      if (url.includes("/so-1/experiments")) return jsonResponse(200, { result: [{ experiment: "exp-b", experiment_name: "Barley 2026" }] });
      if (url.includes("/by_uris")) return jsonResponse(200, { result: (JSON.parse(String(init?.body)) as string[]).map((u) => ({ uri: u, name: u })) });
      if (url.includes("/core/scientific_objects/so-1")) return jsonResponse(200, { result: { uri: "so-1", name: "P", relations: [] } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const detail = await (await realFetch(`${base}/api/node-detail?type=scientific_object&id=so-1`)).json();
    const row = detail.relations[0].items[0].groups.find((g: any) => g.label === "Factor levels");
    assert.deepEqual(row, { label: "Factor levels", field: "hasFactorLevel", type: "factor_level", items: [{ id: "https://phis.pheno.no/id/factor/rep.2", type: "factor_level", label: "Replicate: 2", factor: "https://phis.pheno.no/id/factor/rep" }] });

    const res = await realFetch(`${base}/api/node`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "scientific_object", id: "so-1", experiment: "exp-b", link: { field: "hasGermplasm", uris: ["phis:id/g"] } }) });
    assert.equal(res.status, 200);
    assert.deepEqual(puts[0].relations.map((r: any) => r.property), ["vocabulary:hasFactorLevel", "vocabulary:hasGermplasm"]);
  });
});

test("scientific object in no experiment says why nothing can be set; an experiment lists its derived Species", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/data/count")) return jsonResponse(200, { result: 0 }); // no measured values
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (url.includes("/so-lone/experiments")) return jsonResponse(200, { result: [{ experiment: "phis:set/scientific-object", experiment_name: null }] });
      if (url.includes("/core/scientific_objects/so-lone")) return jsonResponse(200, { result: { uri: "so-lone", name: "Lone" } });
      if (url.includes("/exp-1/species")) return jsonResponse(200, { result: [{ uri: "https://phis.pheno.no/id/barley", name: "Hordeum vulgare" }] });
      if (url.includes("/exp-1/factors")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/scientific_objects?experiment=")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/experiments/exp-1")) return jsonResponse(200, { result: { uri: "exp-1", name: "E" } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const so = await (await realFetch(`${base}/api/node-detail?type=scientific_object&id=so-lone`)).json();
    assert.deepEqual(so.relations, [{ label: "In experiments", field: "experiment", items: [], emptyText: "Not in any experiment. Germplasm and parent can only be set inside an experiment." }]);
    const exp = await (await realFetch(`${base}/api/node-detail?type=experiment&id=exp-1`)).json();
    assert.deepEqual(exp.relations, [{ label: "Species", items: [{ id: "phis:id/barley", type: "germplasm", label: "Hordeum vulgare" }] }]);
  });
});

test("scientific object with measured values: Delete is blocked with the count and where they came from, the fix deletes only its values (counted with the object in the body), then Delete goes through", async () => {
  await withServer(async (base) => {
    let values = 189;
    const writes: string[] = [];
    const counted: unknown[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/data/count")) { counted.push(JSON.parse(String(init?.body))); return jsonResponse(200, { result: values }); }
      if (url.includes("/core/data/provenances/by_targets")) return jsonResponse(200, { result: [{ uri: "prov-1", name: "TraitFinder import 5 Oct" }] });
      if (method === "DELETE") { writes.push(`DELETE ${url.replace(/^.*\/rest/, "")}`); if (url.includes("/core/data?")) values = 0; return jsonResponse(200, { result: "ok" }); }
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (url.includes("/so-1/experiments")) return jsonResponse(200, { result: [{ experiment: "phis:set/scientific-object", experiment_name: null }] });
      if (url.includes("/core/scientific_objects/so-1")) return jsonResponse(200, { result: { uri: "so-1", name: "PB001" } });
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const so = await (await realFetch(`${base}/api/node-detail?type=scientific_object&id=so-1`)).json();
    assert.equal(so.deleteBlocked, "has 189 measured values (from TraitFinder import 5 Oct). Delete them first.");
    assert.deepEqual(so.deleteFix, { label: "Delete its 189 measured values", confirm: "Delete PB001's 189 measured values (from TraitFinder import 5 Oct)? Measured values are research data: they can't be recovered." });
    assert.deepEqual(counted[0], ["so-1"], "the object in the body — as a query parameter PHIS counts everything");

    const refused = await realFetch(`${base}/api/node?type=scientific_object&id=so-1`, { method: "DELETE" });
    assert.equal(refused.status, 409, "the server enforces the block too");
    assert.deepEqual(writes, []);

    assert.notEqual((await realFetch(`${base}/api/node/delete-fix?type=scientific_object&id=so-1`, { method: "POST" })).status, 200, "a POST (sendable cross-site without a preflight) does nothing");
    assert.deepEqual(writes, []);
    assert.equal((await realFetch(`${base}/api/node/delete-fix?type=scientific_object&id=so-1`, { method: "DELETE" })).status, 200);
    assert.deepEqual(writes, ["DELETE /core/data?target=so-1"], "only this object's values");
    assert.equal((await realFetch(`${base}/api/node/delete-fix?type=scientific_object&id=so-1`, { method: "DELETE" })).status, 409, "nothing left to delete first: refused");
    assert.equal(writes.length, 1);
    const after = await (await realFetch(`${base}/api/node-detail?type=scientific_object&id=so-1`)).json();
    assert.equal(after.deleteBlocked, undefined);
    assert.equal(after.deleteFix, undefined);
    assert.equal((await realFetch(`${base}/api/node?type=scientific_object&id=so-1`, { method: "DELETE" })).status, 200);
  });
});

test("scientific object <-> experiment links are operations: /api/link POSTs a copy (skipping ones already there), unlink deletes only that experiment's copy", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    let posted: any = null;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("&parent=")) return jsonResponse(200, { result: [] }); // no children
      const m = init?.method ?? "GET";
      if (m === "POST") { posted = JSON.parse(String(init!.body)); calls.push("POST"); return jsonResponse(201, { result: "so-1" }); }
      if (m === "DELETE") { calls.push("DELETE " + url.split("/core/")[1]); return jsonResponse(200, { result: "ok" }); }
      if (url.includes("/so-1/experiments")) return jsonResponse(200, { result: [{ experiment: "exp-A", experiment_name: "A" }] });
      // With experiment + object selected, the experiment side owns the link: it reads its own SOs.
      if (url.includes("scientific_objects?experiment=exp-A")) return jsonResponse(200, { result: [{ uri: "so-1", name: "Plant 1" }] });
      if (url.includes("scientific_objects?experiment=exp-B")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/scientific_objects/so-1")) return jsonResponse(200, { result: { uri: "so-1", name: "Plant 1", rdf_type: "vocabulary:Plant" } });
      throw new Error(`unexpected fetch: ${m} ${url}`);
    }) as typeof fetch;

    const link = await realFetch(`${base}/api/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ type: "experiment", id: "exp-A" }, { type: "experiment", id: "exp-B" }, { type: "scientific_object", id: "so-1" }] }),
    });
    assert.equal(link.status, 200);
    assert.deepEqual(await link.json(), { ok: true, linkedPairs: 1, alreadyLinked: 1 });
    assert.deepEqual(posted, { uri: "so-1", name: "Plant 1", rdf_type: "vocabulary:Plant", experiment: "exp-B" }, "a copy into exp-B, carrying the global name/type");

    calls.length = 0;
    const unlink = await realFetch(`${base}/api/node`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "scientific_object", id: "so-1", unlink: { field: "experiment", uri: "exp-A" } }),
    });
    assert.equal(unlink.status, 200);
    assert.deepEqual(calls, ["DELETE scientific_objects/so-1?experiment=exp-A"], "only exp-A's copy — never the global one");
  });
});

test("/api/link offers carry-over: germplasm an object has in OTHER experiments, once per value, none for objects without labels; writes nothing itself", async () => {
  await withServer(async (base) => {
    const writes: string[] = [];
    const copies: Record<string, { property: string; value: string }[]> = {
      "so-1|exp-A": [{ property: "vocabulary:hasGermplasm", value: "phis:id/annika" }, { property: "vocabulary:isPartOf", value: "phis:id/blk" }],
      "so-1|exp-C": [{ property: "vocabulary:hasGermplasm", value: "phis:id/arild" }, { property: "vocabulary:hasGermplasm", value: "phis:id/annika" }],
      "so-1|exp-B": [], "so-2|exp-A": [], "so-2|exp-B": [],
    };
    const names: Record<string, string> = { "exp-A": "Barley 2025", "exp-B": "Barley 2027", "exp-C": "Barley 2026" };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("&parent=")) return jsonResponse(200, { result: [] }); // no children
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      const m = init?.method ?? "GET";
      if (url.includes("/by_uris")) return jsonResponse(200, { result: (JSON.parse(String(init?.body)) as string[]).map((u) => ({ uri: u, name: u.split("/").pop() })) });
      if (m !== "GET") { writes.push(`${m} ${url.split("/core/")[1]}`); return jsonResponse(201, { result: "x" }); }
      const exps = url.match(/\/(so-\d)\/experiments/);
      if (exps) {
        const ids = Object.keys(copies).filter((k) => k.startsWith(exps[1] + "|")).map((k) => k.split("|")[1]);
        return jsonResponse(200, { result: ids.map((e) => ({ experiment: e, experiment_name: names[e] })) });
      }
      if (url.includes("scientific_objects?experiment=exp-B")) return jsonResponse(200, { result: [] });
      const copy = url.match(/scientific_objects\/(so-\d)\?experiment=(exp-\w)/);
      if (copy) return jsonResponse(200, { result: { uri: copy[1], relations: copies[`${copy[1]}|${copy[2]}`] } });
      const glob = url.match(/scientific_objects\/(so-\d)$/);
      if (glob) return jsonResponse(200, { result: { uri: glob[1], name: glob[1] === "so-1" ? "Plot 1" : "Plot 2", rdf_type: "vocabulary:Plot" } });
      throw new Error(`unexpected fetch: ${m} ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ type: "experiment", id: "exp-B" }, { type: "scientific_object", id: "so-1" }, { type: "scientific_object", id: "so-2" }] }),
    });
    const body = await res.json();
    const offer = (value: string, label: string, from: string) => ({
      type: "scientific_object", id: "so-1", label: "Plot 1", experiment: "exp-B", experimentLabel: "Barley 2027",
      field: "hasGermplasm", value, valueType: "germplasm", valueLabel: label, from,
    });
    assert.deepEqual(body.carryOver, [offer("phis:id/annika", "annika", "Barley 2025"), offer("phis:id/arild", "arild", "Barley 2026")],
      "annika once (from the first experiment that has it); parent not offered; nothing for so-2");
    assert.deepEqual(writes, ["POST scientific_objects", "POST scientific_objects"], "only the two new copies — no label written");
  });
});

test("/api/link object + germplasm: one experiment = written there; several = needsExperiment (nothing written); picked = only those copies; none = notInAny", async () => {
  await withServer(async (base) => {
    const puts: { so: string; exp: string; values: string[] }[] = [];
    const inExps: Record<string, string[]> = { "so-one": ["exp-a"], "so-two": ["exp-a", "exp-b"], "so-b": ["exp-b"], "so-none": [] };
    const names: Record<string, string> = { "exp-a": "Barley 2025", "exp-b": "Barley 2026" };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (init?.method === "PUT") {
        const b = JSON.parse(String(init.body));
        puts.push({ so: b.uri, exp: b.experiment, values: b.relations.map((r: any) => r.value) });
        return jsonResponse(200, { result: b.uri });
      }
      if (url.includes("&parent=")) return jsonResponse(200, { result: [] });
      const exps = url.match(/\/(so-[\w-]+)\/experiments/);
      if (exps) return jsonResponse(200, { result: inExps[exps[1]].map((e) => ({ experiment: e, experiment_name: names[e] })) });
      const copy = url.match(/scientific_objects\/(so-[\w-]+)\?experiment=/);
      if (copy) return jsonResponse(200, { result: { uri: copy[1], name: copy[1], rdf_type: "vocabulary:Plot", relations: [] } });
      const glob = url.match(/scientific_objects\/(so-[\w-]+)$/);
      if (glob) return jsonResponse(200, { result: { uri: glob[1], name: `Name of ${glob[1]}` } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const link = async (sos: string[], experiments?: string[]) => (await realFetch(`${base}/api/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [...sos.map((id) => ({ type: "scientific_object", id })), { type: "germplasm", id: "phis:id/annika" }], ...(experiments ? { experiments } : {}) }),
    })).json();

    assert.deepEqual(await link(["so-one"]), {
      ok: true, linkedPairs: 1, alreadyLinked: 0, touched: ["exp-a"],
      written: [{ id: "so-one", values: ["phis:id/annika"], experiments: ["Barley 2025"], only: true }],
    }, "says where, and that nobody was asked (its only experiment)");
    assert.deepEqual(puts, [{ so: "so-one", exp: "exp-a", values: ["phis:id/annika"] }]);

    puts.length = 0;
    assert.deepEqual(await link(["so-one", "so-two"]), { needsExperiment: { notInAny: [], experiments: [
      { id: "exp-a", label: "Barley 2025", objects: 2 }, { id: "exp-b", label: "Barley 2026", objects: 1 },
    ], objects: 2 } });
    assert.equal(puts.length, 0, "nothing written while asking");

    const picked = await link(["so-two", "so-b"], ["exp-a"]);
    assert.deepEqual(puts, [{ so: "so-two", exp: "exp-a", values: ["phis:id/annika"] }], "only the picked experiment's copy");
    assert.equal(picked.skipped, 1, "so-b isn't in exp-a");

    puts.length = 0;
    assert.deepEqual(await link(["so-none", "so-one"]), { needsExperiment: { notInAny: [{ id: "so-none", label: "Name of so-none" }] } });
    assert.equal(puts.length, 0);
  });
});

test("/api/parent: written only in an experiment BOTH share (replacing an earlier parent); several shared = needsExperiment; none shared = noShared; nothing written while asking", async () => {
  await withServer(async (base) => {
    const puts: { so: string; exp: string; relations: string[] }[] = [];
    const inExps: Record<string, string[]> = { plot: ["exp-a", "exp-b"], block: ["exp-b"], block2: ["exp-a", "exp-b"], lone: ["exp-c"] };
    const names: Record<string, string> = { "exp-a": "Barley 2025", "exp-b": "Barley 2026", "exp-c": "Barley 2027" };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (init?.method === "PUT") {
        const b = JSON.parse(String(init.body));
        puts.push({ so: b.uri, exp: b.experiment, relations: b.relations.map((r: any) => `${r.property.split(":").pop()}=${r.value}`) });
        return jsonResponse(200, { result: b.uri });
      }
      const exps = url.match(/scientific_objects\/(\w+)\/experiments/);
      if (exps) return jsonResponse(200, { result: inExps[exps[1]].map((e) => ({ experiment: e, experiment_name: names[e] })) });
      const copy = url.match(/scientific_objects\/(\w+)\?experiment=/);
      if (copy) return jsonResponse(200, { result: { uri: copy[1], name: copy[1], rdf_type: "vocabulary:Plot", relations: [
        { property: "vocabulary:isPartOf", value: "old-block" }, { property: "vocabulary:hasGermplasm", value: "annika" },
      ] } });
      const glob = url.match(/scientific_objects\/(\w+)$/);
      if (glob) return jsonResponse(200, { result: { uri: glob[1], name: `The ${glob[1]}` } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const parent = async (pairs: { child: string; parent: string }[], experiments?: string[]) => (await realFetch(`${base}/api/parent`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "scientific_object", pairs, ...(experiments ? { experiments } : {}) }),
    }));

    assert.deepEqual(await (await parent([{ child: "plot", parent: "block" }])).json(), {
      ok: true, linkedPairs: 1, touched: ["exp-b"],
      written: [{ child: "plot", parent: "block", experiments: ["Barley 2026"], only: true }],
    });
    assert.deepEqual(puts, [{ so: "plot", exp: "exp-b", relations: ["hasGermplasm=annika", "isPartOf=block"] }], "only the shared exp-b; old parent replaced, germplasm kept");

    puts.length = 0;
    assert.deepEqual(await (await parent([{ child: "plot", parent: "block2" }])).json(), { needsExperiment: { notInAny: [], experiments: [
      { id: "exp-a", label: "Barley 2025", objects: 1 }, { id: "exp-b", label: "Barley 2026", objects: 1 },
    ], objects: 1 } });
    assert.deepEqual(await (await parent([{ child: "lone", parent: "block" }])).json(), { needsExperiment: { noShared: [
      { id: "lone", label: "The lone", parent: "block", parentLabel: "The block", parentExperiments: [{ id: "exp-b", label: "Barley 2026" }] },
    ] } });
    assert.equal(puts.length, 0, "nothing written while asking");

    await parent([{ child: "plot", parent: "block2" }], ["exp-a"]);
    assert.deepEqual(puts.map((p) => p.exp), ["exp-a"]);
    assert.equal((await parent([{ child: "plot", parent: "plot" }])).status, 400, "an object can't be its own parent");
  });
});

test("scientific object with a location history: detail says why Delete won't work, DELETE is refused (409) before any OpenSILEX delete", async () => {
  await withServer(async (base) => {
    const deletes: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (init?.method === "DELETE") { deletes.push(url); return jsonResponse(200, { result: "ok" }); }
      if (url.includes("/so-geo/experiments")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/scientific_objects/so-geo")) {
        return jsonResponse(200, { result: { uri: "so-geo", name: "Geo plot", location: { geojson: { type: "Feature", geometry: { type: "Point", coordinates: [1, 2] } } } } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const detail = await (await realFetch(`${base}/api/node-detail?type=scientific_object&id=so-geo`)).json();
    assert.match(detail.deleteBlocked, /location history/);
    const del = await realFetch(`${base}/api/node?type=scientific_object&id=so-geo`, { method: "DELETE" });
    assert.equal(del.status, 409);
    assert.match((await del.json()).error, /^It has a location history in PHIS/);
    assert.deepEqual(deletes, []);
  });
});

test("setting germplasm on an object in an experiment offers its children there that lack it (childOffer) — writes nothing to them", async () => {
  await withServer(async (base) => {
    const puts: string[] = [];
    const rels: Record<string, { property: string; value: string }[]> = {
      plot: [], "plant-1": [{ property: "vocabulary:isPartOf", value: "plot" }], "plant-2": [{ property: "vocabulary:isPartOf", value: "plot" }, { property: "vocabulary:hasGermplasm", value: "phis:id/annika" }],
    };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (init?.method === "PUT") { const b = JSON.parse(String(init.body)); puts.push(b.uri); rels[b.uri] = b.relations; return jsonResponse(200, { result: b.uri }); }
      if (url.includes("/by_uris")) return jsonResponse(200, { result: (JSON.parse(String(init?.body)) as string[]).map((u) => ({ uri: u, name: u === "phis:id/annika" ? "Annika" : u })) });
      if (url.includes("scientific_objects?experiment=exp-b&parent=plot")) return jsonResponse(200, { result: [{ uri: "plant-1", name: "Plant 1" }, { uri: "plant-2", name: "Plant 2" }] });
      if (url.includes("&parent=")) return jsonResponse(200, { result: [] }); // no children
      const exps = url.match(/scientific_objects\/([\w-]+)\/experiments/);
      if (exps) return jsonResponse(200, { result: [{ experiment: "exp-b", experiment_name: "Barley 2026" }] });
      const copy = url.match(/scientific_objects\/([\w-]+)\?experiment=/);
      if (copy) return jsonResponse(200, { result: { uri: copy[1], name: copy[1], rdf_type: "vocabulary:Plot", relations: rels[copy[1]] } });
      const glob = url.match(/scientific_objects\/([\w-]+)$/);
      if (glob) return jsonResponse(200, { result: { uri: glob[1], name: glob[1] === "plot" ? "Plot 1" : glob[1] } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const res = await (await realFetch(`${base}/api/node`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "scientific_object", id: "plot", experiment: "exp-b", link: { field: "hasGermplasm", uris: ["phis:id/annika"] } }),
    })).json();
    assert.deepEqual(res.childOffer, [{
      type: "scientific_object", id: "plant-1", label: "Plant 1", experiment: "exp-b", experimentLabel: "Barley 2026",
      field: "hasGermplasm", value: "phis:id/annika", valueType: "germplasm", valueLabel: "Annika", from: "Plot 1", parent: "plot",
    }], "plant-2 already has Annika");
    assert.deepEqual(puts, ["plot"], "only the plot was written");
  });
});

test("/api/unlink: lists the links BETWEEN the selected items in words (nothing written), then removes exactly those on confirm", async () => {
  await withServer(async (base) => {
    const puts: { so: string; relations: string[] }[] = [];
    const rels: Record<string, { property: string; value: string }[]> = {
      plot: [{ property: "vocabulary:hasGermplasm", value: "phis:id/annika" }, { property: "vocabulary:isPartOf", value: "block" }, { property: "vocabulary:hasGermplasm", value: "phis:id/other" }],
      block: [],
    };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("&parent=")) return jsonResponse(200, { result: [] }); // no children
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (init?.method === "PUT") { const b = JSON.parse(String(init.body)); puts.push({ so: b.uri, relations: b.relations.map((r: any) => r.value) }); rels[b.uri] = b.relations; return jsonResponse(200, { result: b.uri }); }
      if (url.includes("/by_uris")) return jsonResponse(200, { result: (JSON.parse(String(init?.body)) as string[]).map((u) => ({ uri: u, name: u })) });
      const exps = url.match(/scientific_objects\/(\w+)\/experiments/);
      if (exps) return jsonResponse(200, { result: [{ experiment: "exp-b", experiment_name: "Wheat 2026" }] });
      const copy = url.match(/scientific_objects\/(\w+)\?experiment=/);
      if (copy) return jsonResponse(200, { result: { uri: copy[1], name: copy[1], rdf_type: "vocabulary:Plot", relations: rels[copy[1]] } });
      const glob = url.match(/scientific_objects\/(\w+)$/);
      if (glob) return jsonResponse(200, { result: { uri: glob[1], name: glob[1] === "plot" ? "Plot 1" : "Block A" } });
      if (url.includes("/core/germplasm/")) return jsonResponse(200, { result: { uri: "phis:id/annika", name: "Annika" } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const items = [{ type: "scientific_object", id: "plot" }, { type: "germplasm", id: "phis:id/annika" }, { type: "scientific_object", id: "block" }];
    const post = async (confirm: boolean) => (await realFetch(`${base}/api/unlink`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items, confirm }) })).json();

    assert.deepEqual((await post(false)).links.sort(), ["Annika on Plot 1 in Wheat 2026", "Plot 1 is part of Block A in Wheat 2026"]);
    assert.equal(puts.length, 0, "the dry run writes nothing");

    const done = await post(true);
    assert.equal(done.removed.length, 2);
    assert.deepEqual(puts.at(-1)!.relations, ["phis:id/other"], "only Annika and the parent removed; the other germplasm kept");
  });
});

test("'Contains' on a parent lists its children in that experiment; removing one clears the CHILD's isPartOf (the parent isn't written)", async () => {
  await withServer(async (base) => {
    const puts: { so: string; relations: string[] }[] = [];
    const rels: Record<string, { property: string; value: string }[]> = { row: [], "plant-b": [{ property: "vocabulary:isPartOf", value: "row" }, { property: "vocabulary:hasGermplasm", value: "zebra" }] };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/data/count")) return jsonResponse(200, { result: 0 }); // no measured values
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (init?.method === "PUT") { const b = JSON.parse(String(init.body)); puts.push({ so: b.uri, relations: b.relations.map((r: any) => r.value) }); rels[b.uri] = b.relations; return jsonResponse(200, { result: b.uri }); }
      if (url.includes("/by_uris")) return jsonResponse(200, { result: (JSON.parse(String(init?.body)) as string[]).map((u) => ({ uri: u, name: u === "plant-b" ? "Plant B" : u })) });
      if (url.includes("&parent=row")) return jsonResponse(200, { result: Object.keys(rels).filter((k) => rels[k].some((r) => r.property.endsWith("isPartOf") && r.value === "row")).map((k) => ({ uri: k, name: k })) });
      if (url.includes("&parent=")) return jsonResponse(200, { result: [] });
      const exps = url.match(/scientific_objects\/([\w-]+)\/experiments/);
      if (exps) return jsonResponse(200, { result: [{ experiment: "exp-b", experiment_name: "Wheat 2026" }] });
      const copy = url.match(/scientific_objects\/([\w-]+)\?experiment=/);
      if (copy) return jsonResponse(200, { result: { uri: copy[1], name: copy[1], rdf_type: "vocabulary:Plot", relations: rels[copy[1]] } });
      const glob = url.match(/scientific_objects\/([\w-]+)$/);
      if (glob) return jsonResponse(200, { result: { uri: glob[1], name: glob[1] } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const contains = async () => (await (await realFetch(`${base}/api/node-detail?type=scientific_object&id=row`)).json()).relations[0].items[0].groups.find((g: any) => g.label === "Contains");
    assert.deepEqual(await contains(), { label: "Contains", field: "contains", type: "scientific_object", items: [{ id: "plant-b", type: "scientific_object", label: "Plant B" }] });

    const res = await realFetch(`${base}/api/node`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "scientific_object", id: "row", experiment: "exp-b", unlink: { field: "contains", uri: "plant-b" } }) });
    assert.equal(res.status, 200);
    assert.deepEqual(puts, [{ so: "plant-b", relations: ["zebra"] }], "only the child written: its parent gone, its germplasm kept");
    assert.deepEqual((await contains()).items, []);
  });
});

test("GET /api/node-detail rejects an unsupported type or missing id", async () => {
  await withServer(async (base) => {
    // Germplasm used to be the unsupported example; it has a view now, and the old request only passed because live PHIS answered 400.
    // Both bad requests are refused before PHIS is asked, so the test needs no PHIS (CI has none).
    assert.equal((await realFetch(`${base}/api/node-detail?type=nonsense&id=x`)).status, 400);
    assert.equal((await realFetch(`${base}/api/node-detail?type=germplasm`)).status, 400);
  });
});

test("GET /api/node-detail maps a FacilityGetDTO into relation groups", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/devices?facility=")) return jsonResponse(200, { result: [] }); // no devices located there
      if (url.includes("/core/facilities/fac-1")) {
        return jsonResponse(200, {
          result: {
            uri: "fac-1",
            name: "Greenhouse 1",
            organizations: [{ uri: "org-1", name: "UiT" }],
            sites: [],
            devices: [{ uri: "dev-1", name: "Camera A" }],
          },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/node-detail?type=facility&id=fac-1`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      uri: "fac-1",
      actions: ["rename", "delete", "link"],
      relations: [
        // "field" present = unlinkable from the detail pane (see updateLinkFields); Devices
        // isn't settable on FacilityUpdateDTO at all, so it has no field.
        { label: "Organizations", field: "organizations", items: [{ id: "org-1", type: "organization", label: "UiT" }] },
        { label: "Devices", items: [{ id: "dev-1", type: "device", label: "Camera A" }] },
      ],
    });
  });
});

test("GET /api/node-detail maps an OrganizationGetDTO into relation groups, skipping empty ones (children/sites/experiments)", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/organisations/org-1")) {
        return jsonResponse(200, {
          result: {
            uri: "org-1",
            name: "UiT",
            parents: [],
            children: [{ uri: "org-2", name: "BFE" }],
            facilities: [{ uri: "fac-1", name: "Greenhouse 1" }],
            sites: [],
            experiments: [],
          },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/node-detail?type=organization&id=org-1`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      uri: "org-1",
      actions: ["rename", "delete", "link"],
      relations: [
        // children isn't settable on OrganizationUpdateDTO — no field. facilities is.
        { label: "Child organizations", items: [{ id: "org-2", type: "organization", label: "BFE" }] },
        { label: "Facilities", field: "facilities", items: [{ id: "fac-1", type: "facility", label: "Greenhouse 1" }] },
      ],
    });
  });
});

test("PUT /api/node on an organization carries only its settable link fields (parents/facilities) forward, not read-only ones (children/sites/experiments)", async () => {
  await withServer(async (base) => {
    let putBody: unknown = null;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/organisations/org-1") && init?.method === undefined) {
        return jsonResponse(200, {
          result: {
            uri: "org-1",
            name: "Old Name",
            parents: [{ uri: "parent-1" }],
            children: [{ uri: "child-1" }],
            facilities: [{ uri: "fac-1" }],
            sites: [{ uri: "site-1" }],
            experiments: [{ uri: "exp-1" }],
          },
        });
      }
      if (url.endsWith("/core/organisations") && init?.method === "PUT") {
        putBody = JSON.parse(String(init.body));
        return jsonResponse(200, { result: "org-1" });
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/node`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "organization", id: "org-1", name: "New Name" }),
    });

    assert.equal(res.status, 200);
    assert.deepEqual(putBody, { uri: "org-1", name: "New Name", parents: ["parent-1"], facilities: ["fac-1"], groups: [] });
  });
});

test("PUT /api/node with `unlink` drops just that one uri from its field, keeps the current name, and returns the refreshed relations (not a second GET needed)", async () => {
  await withServer(async (base) => {
    let putBody: unknown = null;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/devices?facility=")) return jsonResponse(200, { result: [] }); // no devices located there
      if (url.includes("/core/facilities/fac-1") && init?.method === undefined) {
        return jsonResponse(200, {
          result: {
            uri: "fac-1",
            name: "Greenhouse 1",
            organizations: [
              { uri: "org-1", name: "UiT" },
              { uri: "org-2", name: "NMBU" },
            ],
            sites: [],
          },
        });
      }
      if (url.endsWith("/core/facilities") && init?.method === "PUT") {
        putBody = JSON.parse(String(init.body));
        return jsonResponse(200, { result: "fac-1" });
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/node`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "facility", id: "fac-1", unlink: { field: "organizations", uri: "org-1" } }),
    });

    assert.equal(res.status, 200);
    // name wasn't in the request body — carried forward from the current DTO, not blanked.
    assert.deepEqual(putBody, { uri: "fac-1", name: "Greenhouse 1", organizations: ["org-2"], sites: [], variableGroups: [] });
    const body = await res.json();
    assert.deepEqual(body.relations, [
      { label: "Organizations", field: "organizations", items: [{ id: "org-2", type: "organization", label: "NMBU" }] },
    ]);
  });
});

test("GET /api/node-detail: a variable shows its four parts and what its values are; a unit lists the variables using it, with its symbol (the unit stays read-only)", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/variables/var-1")) {
        return jsonResponse(200, { result: {
          uri: "var-1", name: "Plant Height Max", description: "TraitFinder column", datatype: "http://www.w3.org/2001/XMLSchema#decimal",
          entity: { uri: "ent-1", name: "Plant" }, characteristic: { uri: "ch-1", name: "Plant Height Max" },
          method: { uri: "m-1", name: "PlantEye 3D scan" }, unit: { uri: "u-1", name: "Millimeter", symbol: "mm" }, entity_of_interest: null,
        } });
      }
      if (url.includes("/core/experiments/factors?")) return jsonResponse(200, { result: [] }); // the unit page also looks for factors that use it
      if (url.includes("/core/data/count")) return jsonResponse(200, { result: 0 });
      if (url.includes("/core/variables_group?")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/units/u-1")) return jsonResponse(200, { result: { uri: "u-1", name: "Millimeter", symbol: "mm", description: null } });
      if (url.includes("/core/variables?unit=u-1")) return jsonResponse(200, { result: [{ uri: "var-1", name: "Plant Height Max" }] });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    assert.deepEqual(await (await realFetch(`${base}/api/node-detail?type=variable&id=var-1`)).json(), {
      uri: "var-1", actions: ["rename", "delete", "link"], deleteRemovesLinks: true,
      facts: [{ label: "Values", value: "decimal numbers" }, { label: "Description", value: "TraitFinder column" }],
      relations: [
        { label: "Entity", items: [{ id: "ent-1", type: "entity", label: "Plant" }] },
        { label: "Characteristic", items: [{ id: "ch-1", type: "characteristic", label: "Plant Height Max" }] },
        { label: "Method", items: [{ id: "m-1", type: "method", label: "PlantEye 3D scan" }] },
        { label: "Unit", items: [{ id: "u-1", type: "unit", label: "Millimeter" }] },
        { label: "In variable groups", items: [], emptyText: "In no variable group." },
        { label: "Measured by", field: "measures", items: [], emptyText: "Measured by no device." },
      ],
    });
    assert.deepEqual(await (await realFetch(`${base}/api/node-detail?type=unit&id=u-1`)).json(), {
      uri: "u-1", actions: ["rename", "delete", "link"],
      facts: [{ label: "Symbol", value: "mm" }],
      relations: [{ label: "Variables", items: [{ id: "var-1", type: "variable", label: "Plant Height Max" }] }],
    });
  });
});

test("GET /api/node-detail surfaces a real OpenSILEX error (e.g. 404) as its own status/message, not a generic 502", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/facilities/missing")) {
        return jsonResponse(404, { result: { message: "Facility URI not found" } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/node-detail?type=facility&id=missing`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, "Facility URI not found");
  });
});

test("PUT /api/node reads the current facility first and carries organizations/sites forward unchanged (no accidental unlink)", async () => {
  await withServer(async (base) => {
    let putBody: unknown = null;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/facilities/fac-1") && (!init || init.method === undefined)) {
        return jsonResponse(200, {
          result: { uri: "fac-1", name: "Old Name", organizations: [{ uri: "org-1" }], sites: [{ uri: "site-1" }] },
        });
      }
      if (url.endsWith("/core/facilities") && init?.method === "PUT") {
        putBody = JSON.parse(String(init.body));
        return jsonResponse(200, { result: "fac-1" });
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/node`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "facility", id: "fac-1", name: "New Name" }),
    });

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { id: "fac-1", type: "facility", label: "New Name" });
    assert.deepEqual(putBody, { uri: "fac-1", name: "New Name", organizations: ["org-1"], sites: ["site-1"], variableGroups: [] });
  });
});

test("PUT /api/node with `link` (no name) adds the uri to that field, carries the current name forward, and doesn't require a second endpoint", async () => {
  // This is what powers explicit organization<->organization direction ("set as parent" /
  // "set as child") — a plain PUT /api/node, not a new route, since the only thing that
  // differs from unlink is adding instead of removing.
  await withServer(async (base) => {
    let putBody: unknown = null;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/organisations/org-a") && init?.method === undefined) {
        return jsonResponse(200, { result: { uri: "org-a", name: "Org A", parents: [{ uri: "org-existing" }], facilities: [] } });
      }
      if (url.endsWith("/core/organisations") && init?.method === "PUT") {
        putBody = JSON.parse(String(init.body));
        return jsonResponse(200, { result: "org-a" });
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/node`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "organization", id: "org-a", link: { field: "parents", uris: ["org-b"] } }),
    });

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { id: "org-a", type: "organization", label: "Org A" });
    assert.deepEqual(putBody, { uri: "org-a", name: "Org A", parents: ["org-existing", "org-b"], facilities: [], groups: [] });
  });
});

test("DELETE /api/node surfaces an OpenSILEX 409 (referential-integrity conflict) with its real message", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/facilities/fac-1") && !init?.method) return jsonResponse(200, { result: { uri: "fac-1", name: "F" } });
      if (url.includes("/core/devices?facility=")) return jsonResponse(200, { result: [] }); // no devices located there
      if (url.includes("/core/facilities/fac-1") && init?.method === "DELETE") {
        return jsonResponse(409, { result: { message: "The facility cannot be deleted because it is used in 1 Triples" } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/node?type=facility&id=fac-1`, { method: "DELETE" });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.match(body.error, /cannot be deleted/);
  });
});

test("DELETE /api/node succeeds when OpenSILEX allows it", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/facilities/fac-1") && !init?.method) return jsonResponse(200, { result: { uri: "fac-1", name: "F" } });
      if (url.includes("/core/devices?facility=")) return jsonResponse(200, { result: [] }); // no devices located there
      if (url.includes("/core/facilities/fac-1") && init?.method === "DELETE") {
        return jsonResponse(200, { result: "fac-1" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/node?type=facility&id=fac-1`, { method: "DELETE" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  });
});


test("POST /api/link rejects fewer than two items", async () => {
  await withServer(async (base) => {
    const res = await realFetch(`${base}/api/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ type: "organization", id: "org-1" }] }),
    });
    assert.equal(res.status, 400);
  });
});

test("POST /api/link rejects a selection where nothing resolves (all same type)", async () => {
  await withServer(async (base) => {
    const res = await realFetch(`${base}/api/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [
          { type: "organization", id: "org-1" },
          { type: "organization", id: "org-2" },
        ],
      }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /nothing in this selection can be linked directly/);
  });
});

test("POST /api/link rejects a type pair with no settable relation between them", async () => {
  await withServer(async (base) => {
    const res = await realFetch(`${base}/api/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [
          { type: "organization", id: "org-1" },
          { type: "device", id: "dev-1" },
        ],
      }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /nothing in this selection can be linked directly/);
  });
});

test("POST /api/link with a 1:1 pair adds the other node's uri to the owning side's field, keeping existing links and its own name", async () => {
  await withServer(async (base) => {
    let putBody: unknown = null;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/organisations/org-1") && init?.method === undefined) {
        return jsonResponse(200, { result: { uri: "org-1", name: "UiT", parents: [], facilities: [{ uri: "fac-existing" }] } });
      }
      if (url.endsWith("/core/organisations") && init?.method === "PUT") {
        putBody = JSON.parse(String(init.body));
        return jsonResponse(200, { result: "org-1" });
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [
          { type: "organization", id: "org-1" },
          { type: "facility", id: "fac-new" },
        ],
      }),
    });

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, linkedPairs: 1, alreadyLinked: 0 });
    // The organization owns the "facilities" field — its existing link (fac-existing) stays,
    // the new one (fac-new) is appended, and its own name is carried forward untouched.
    assert.deepEqual(putBody, { uri: "org-1", name: "UiT", parents: [], facilities: ["fac-existing", "fac-new"], groups: [] });
  });
});

test("POST /api/link is a no-op on the wire if the two are already linked (no duplicate uri)", async () => {
  await withServer(async (base) => {
    let putBody: unknown = null;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/organisations/org-1") && init?.method === undefined) {
        return jsonResponse(200, { result: { uri: "org-1", name: "UiT", parents: [], facilities: [{ uri: "fac-1" }] } });
      }
      if (url.endsWith("/core/organisations") && init?.method === "PUT") {
        putBody = JSON.parse(String(init.body));
        return jsonResponse(200, { result: "org-1" });
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [
          { type: "organization", id: "org-1" },
          { type: "facility", id: "fac-1" },
        ],
      }),
    });

    assert.equal(res.status, 200);
    // The uri was already linked, so the count reports it as such rather than claiming a fresh
    // link happened for what was actually a no-op PUT.
    assert.deepEqual(await res.json(), { ok: true, linkedPairs: 0, alreadyLinked: 1 });
    assert.deepEqual(putBody, { uri: "org-1", name: "UiT", parents: [], facilities: ["fac-1"], groups: [] });
  });
});

test("POST /api/link with N facilities and 1 organization batches all N into ONE PUT to the org, not N separate calls", async () => {
  await withServer(async (base) => {
    let putBody: unknown = null;
    let putCount = 0;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/organisations/org-1") && init?.method === undefined) {
        return jsonResponse(200, { result: { uri: "org-1", name: "UiT", parents: [], facilities: [] } });
      }
      if (url.endsWith("/core/organisations") && init?.method === "PUT") {
        putCount++;
        putBody = JSON.parse(String(init.body));
        return jsonResponse(200, { result: "org-1" });
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [
          { type: "organization", id: "org-1" },
          { type: "facility", id: "fac-1" },
          { type: "facility", id: "fac-2" },
          { type: "facility", id: "fac-3" },
          { type: "facility", id: "fac-4" },
        ],
      }),
    });

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, linkedPairs: 4, alreadyLinked: 0 });
    assert.equal(putCount, 1, "expected exactly one PUT to the organization, not one per facility");
    assert.deepEqual(putBody, { uri: "org-1", name: "UiT", parents: [], facilities: ["fac-1", "fac-2", "fac-3", "fac-4"], groups: [] });
  });
});

for (const withAddress of [false, true]) {
  test(`PUT /api/node rename on a site ${withAddress ? "WITH an address is refused (409, no PUT) — OpenSILEX corrupts it" : "keeps non-link fields (description/rdf_type/groups) — a full-replace PUT must not wipe them"}`, async () => {
    await withServer(async (base) => {
      let putBody: unknown = null;
      const dto = {
        uri: "site-1", name: "Old", rdf_type: "org:Site", description: "Holt farm", address: withAddress ? { locality: "Tromsø" } : null,
        groups: [{ uri: "grp-1", name: "G" }], organizations: [{ uri: "org-1", name: "NIBIO" }], facilities: [],
      };
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
        if (url.includes("/core/sites/site-1") && init?.method === undefined) return jsonResponse(200, { result: dto });
        if (url.endsWith("/core/sites") && init?.method === "PUT") {
          putBody = JSON.parse(String(init.body));
          return jsonResponse(200, { result: "site-1" });
        }
        throw new Error(`unexpected fetch: ${url} ${init?.method}`);
      }) as typeof fetch;

      const res = await realFetch(`${base}/api/node`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "site", id: "site-1", name: "New" }),
      });

      if (withAddress) {
        assert.equal(res.status, 409);
        assert.equal(putBody, null, "must not PUT at all");
      } else {
        assert.equal(res.status, 200);
        assert.deepEqual(putBody, {
          uri: "site-1", name: "New", rdf_type: "org:Site", description: "Holt farm", address: null,
          groups: ["grp-1"], organizations: ["org-1"], facilities: [],
        });
      }
    });
  });
}

test("POST /api/link with an organization and a site PUTs to the SITE (org's `sites` is derived, not settable)", async () => {
  await withServer(async (base) => {
    let putBody: unknown = null;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/sites/site-1") && init?.method === undefined) {
        return jsonResponse(200, { result: { uri: "site-1", name: "Holt", organizations: [], facilities: [] } });
      }
      if (url.endsWith("/core/sites") && init?.method === "PUT") {
        putBody = JSON.parse(String(init.body));
        return jsonResponse(200, { result: "site-1" });
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ type: "organization", id: "org-1" }, { type: "site", id: "site-1" }] }),
    });

    assert.equal(res.status, 200);
    assert.deepEqual(putBody, { uri: "site-1", name: "Holt", organizations: ["org-1"], facilities: [], groups: [] });
  });
});

test("GET /api/elsewhere: for an experiment's objects, the OTHER experiments each is in — one list per experiment, not one call per object", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (url.includes("/core/experiments?page_size=")) return jsonResponse(200, { result: [
        { uri: "https://phis.pheno.no/id/exp-a", name: "Trial A" }, { uri: "https://phis.pheno.no/id/exp-b", name: "Trial B" }, { uri: "https://phis.pheno.no/id/exp-c", name: "Trial C" },
      ] });
      const lists: Record<string, string[]> = { "exp-a": ["so-1", "so-2", "so-3"], "exp-b": ["so-2", "so-9"], "exp-c": ["so-2", "so-3"] };
      const m = url.match(/scientific_objects\?experiment=([^&]+)/);
      if (m) return jsonResponse(200, { result: (lists[decodeURIComponent(m[1]).split("/").pop()!] ?? []).map((uri) => ({ uri })) });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const res = await realFetch(`${base}/api/elsewhere?experiment=${encodeURIComponent("phis:id/exp-a")}`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      "so-2": [{ id: "https://phis.pheno.no/id/exp-b", label: "Trial B" }, { id: "https://phis.pheno.no/id/exp-c", label: "Trial C" }],
      "so-3": [{ id: "https://phis.pheno.no/id/exp-c", label: "Trial C" }],
    }, "so-1 is only here; itself (prefixed vs full uri) is skipped");
    assert.equal(calls.filter((c) => c.includes("scientific_objects?experiment=")).length, 3, "one list per experiment");
  });
});

test("under a BASE_PATH, the bare sub-path redirects to its trailing-slash form before any page script runs", async () => {
  process.env.BASE_PATH = "/portal";
  try {
    await withServer(async (base) => {
      const res = await realFetch(`${base}/portal`, { redirect: "manual" });
      assert.equal(res.status, 301);
      assert.equal(res.headers.get("location"), "/portal/");
      const page = await realFetch(`${base}/portal/`, { redirect: "manual" });
      assert.equal(page.status, 200, "the slash form is served as before");
    });
  } finally {
    delete process.env.BASE_PATH;
  }
});

// ---------- /api/search ----------
const SEARCH_NS = { result: { phis: "https://phis.pheno.no/" } };
function searchStub(calls: string[], overrides: Record<string, () => Response> = {}) {
  return (async (url: string) => {
    calls.push(url);
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "t" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, SEARCH_NS);
    for (const [part, make] of Object.entries(overrides)) if (url.includes(part)) return make();
    if (url.includes("/core/germplasm?")) return jsonResponse(200, {
      result: [{ uri: "https://phis.pheno.no/id/germplasm/annika", name: "Annika", species: "phis:id/germplasm/barley" }],
      metadata: { pagination: { totalCount: 182 } },
    });
    if (url.includes("/core/experiments/factors?")) return jsonResponse(200, { result: [], metadata: { pagination: { totalCount: 0 } } });
    if (url.includes("/core/experiments?")) return jsonResponse(200, { result: [{ uri: "e1", name: "Annika trial" }], metadata: { pagination: { totalCount: 1 } } });
    if (url.includes("/core/organisations")) return jsonResponse(200, { result: [{ uri: "o1", name: "Annika Institute" }, { uri: "o2", name: "Other" }] });
    if (url.includes("/core/facilities?")) return jsonResponse(200, { result: [{ uri: "f1", name: "Greenhouse" }] });
    if (url.includes("/core/sites?")) return jsonResponse(200, { result: [] });
    return jsonResponse(200, { result: [], metadata: { pagination: { totalCount: 0 } } });
  }) as typeof fetch;
}

test("GET /api/search fans out with OpenSILEX's name filter (20 a type), totals from pagination, rows like the list route's; types that ignore name= are filtered here", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    globalThis.fetch = searchStub(calls);
    const res = await realFetch(`${base}/api/search?q=ann`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), [
      { type: "experiment", total: 1, items: [{ id: "e1", type: "experiment", label: "Annika trial" }] },
      { type: "germplasm", total: 182, items: [{ id: "phis:id/germplasm/annika", type: "germplasm", label: "Annika", parent: "phis:id/germplasm/barley" }] },
      { type: "organization", total: 1, items: [{ id: "o1", type: "organization", label: "Annika Institute" }] },
    ]);
    assert.ok(calls.some((u) => u.includes("/core/germplasm?name=ann&page_size=20&page=0")));
    assert.ok(!calls.some((u) => u.includes("/core/organisations?name=")), "organisations ignores name= — never sent");
    assert.ok(!calls.some((u) => /\/core\/(facilities|sites)\?name=/.test(u)), "facilities/sites ignore name= — never sent");
  });
});

test("GET /api/search: one failing type is reported, the others still answer", async () => {
  await withServer(async (base) => {
    globalThis.fetch = searchStub([], { "/core/germplasm?": () => jsonResponse(500, { result: { message: "boom" } }) });
    const body = await (await realFetch(`${base}/api/search?q=ann`)).json();
    const g = body.find((x: any) => x.type === "germplasm");
    assert.equal(g.total, 0);
    assert.deepEqual(g.items, []);
    assert.match(g.error, /boom/);
    assert.ok(body.some((x: any) => x.type === "experiment" && x.total === 1));
  });
});

test("GET /api/search?type=&page= asks only that type, at that page (Show more)", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    globalThis.fetch = searchStub(calls);
    const body = await (await realFetch(`${base}/api/search?q=ann&type=germplasm&page=2`)).json();
    assert.equal(body.length, 1);
    assert.equal(body[0].type, "germplasm");
    const opensilex = calls.filter((u) => u.includes("/core/") || u.includes("/security/persons"));
    assert.deepEqual(opensilex.map((u) => u.replace(/^.*\/rest/, "")), ["/core/germplasm?name=ann&page_size=20&page=2"]);
  });
});

test("GET /api/search with an empty query answers [] without asking OpenSILEX", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    globalThis.fetch = searchStub(calls);
    assert.deepEqual(await (await realFetch(`${base}/api/search?q=%20`)).json(), []);
    assert.equal(calls.length, 0);
  });
});

test("GET /api/search: regex characters are escaped (OpenSILEX's name= is a regex) and local filtering stays literal", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    globalThis.fetch = searchStub(calls);
    await realFetch(`${base}/api/search?q=${encodeURIComponent("Plant 1) a.b")}`);
    const sent = calls.find((u) => u.includes("/core/germplasm?"))!;
    assert.equal(decodeURIComponent(sent.split("name=")[1].split("&")[0]), "Plant 1\\) a\\.b");
  });
});

// ---------- factors ----------
const FAC = "https://phis.pheno.no/id/factor/exp.rep";
const facDto = { uri: FAC, name: "Replicate", experiment: "https://phis.pheno.no/id/experiment/exp", levels: [{ uri: `${FAC}.1`, name: "1", description: null }, { uri: `${FAC}.2`, name: "2", description: null }] };
function factorStub(calls: string[], puts: any[] = []) {
  return (async (url: string, init?: RequestInit) => {
    calls.push(url);
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "t" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
    if (init?.method === "PUT") { puts.push(JSON.parse(String(init.body))); return jsonResponse(200, { result: FAC }); }
    if (url.includes("/core/scientific_objects?") && url.includes("factor_levels=")) return jsonResponse(200, { result: [], metadata: { pagination: { totalCount: 100 } } });
    if (url.includes(`/core/experiments/factors/${encodeURIComponent(FAC)}/experiments`)) return jsonResponse(200, { result: [{ uri: facDto.experiment, name: "PBar1x4" }] });
    if (url.includes(`/core/experiments/factors/${encodeURIComponent(FAC)}`)) return jsonResponse(200, { result: facDto });
    if (url.includes(`/core/experiments/${encodeURIComponent(facDto.experiment)}`)) return jsonResponse(200, { result: { uri: facDto.experiment, name: "PBar1x4" } });
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}

test("factor detail: rename and delete allowed, levels are selectable 'Replicate: 1' items, delete warns with the counted cascade", async () => {
  await withServer(async (base) => {
    globalThis.fetch = factorStub([]);
    const d = await (await realFetch(`${base}/api/node-detail?type=factor&id=${encodeURIComponent(FAC)}`)).json();
    assert.deepEqual(d.actions, ["rename", "delete", "link"]);
    assert.equal(d.deleteRemovesLinks, true);
    assert.equal(d.deleteWarning, "It also removes its level from 100 scientific objects in PBar1x4.");
    const levels = d.relations.find((r: any) => r.label === "Levels");
    assert.deepEqual(levels.items, [
      { id: `${FAC}.1`, type: "factor_level", label: "Replicate: 1", factor: FAC },
      { id: `${FAC}.2`, type: "factor_level", label: "Replicate: 2", factor: FAC },
    ]);
  });
});

test("factor rename sends the levels back with their uris and keeps category, description and matches (the PUT replaces the whole factor)", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    const extra = { category: "http://aims.fao.org/aos/agrovoc/c_1234", description: "Irrigation regime", exact_match: ["http://x/e"], close_match: [], broad_match: ["http://x/b"], narrow_match: [] };
    const stub = factorStub([], puts);
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (!init?.method && url.includes(`/core/experiments/factors/${encodeURIComponent(FAC)}`) && !url.includes("/experiments?") && !url.endsWith("/experiments")) {
        return jsonResponse(200, { result: { ...facDto, ...extra, publisher: { uri: "u" }, publication_date: "2026-10-01" } });
      }
      return stub(url, init);
    }) as typeof fetch;
    const res = await realFetch(`${base}/api/node`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "factor", id: FAC, name: "Block" }) });
    assert.equal(res.status, 200);
    assert.deepEqual(puts[0], { uri: FAC, name: "Block", experiment: facDto.experiment, ...extra, levels: facDto.levels });
  });
});

test("factor level detail: its factor, its experiment and the scientific objects that have it", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    const stub = factorStub(calls);
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes(`/core/experiments/factors/levels/${encodeURIComponent(`${FAC}.2`)}`)) return jsonResponse(200, { result: { uri: `${FAC}.2`, name: "2" } });
      if (url.includes("/core/scientific_objects?") && url.includes(`factor_levels=${encodeURIComponent(`${FAC}.2`)}`) && url.includes("page_size=500")) {
        return jsonResponse(200, { result: [{ uri: "https://phis.pheno.no/id/scientific-object/so-pb001", name: "PB001" }] });
      }
      return stub(url, init);
    }) as typeof fetch;
    const d = await (await realFetch(`${base}/api/node-detail?type=factor_level&id=${encodeURIComponent(`${FAC}.2`)}`)).json();
    const group = (label: string) => d.relations.find((r: any) => r.label === label)?.items;
    assert.deepEqual(group("Factor"), [{ id: FAC, type: "factor", label: "Replicate" }]);
    assert.deepEqual(group("Experiments"), [{ id: facDto.experiment, type: "experiment", label: "PBar1x4" }]);
    assert.deepEqual(group("Scientific objects"), [{ id: "https://phis.pheno.no/id/scientific-object/so-pb001", type: "scientific_object", label: "PB001" }]);
  });
});

// heldAlso: other experiments the factor is linked into (PHIS lets experiments share a factor).
function levelLinkStub(calls: string[], puts: any[], soExps: Record<string, { experiment: string; experiment_name: string }[]>, rels: any[] = [], heldAlso?: { uri: string; name: string }[]) {
  return (async (url: string, init?: RequestInit) => {
    calls.push(url);
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "t" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
    if (init?.method === "PUT") { puts.push(JSON.parse(String(init.body))); return jsonResponse(200, { result: "ok" }); }
    if (url.includes(`/core/experiments/factors/${encodeURIComponent(FAC)}/experiments`)) return jsonResponse(200, { result: [{ uri: facDto.experiment, name: "PBar1x4" }, ...(heldAlso ?? [])] });
    if (url.includes(`/core/experiments/factors/${encodeURIComponent(FAC)}`)) return jsonResponse(200, { result: facDto });
    if (url.includes(`/core/experiments/${encodeURIComponent(facDto.experiment)}`)) return jsonResponse(200, { result: { uri: facDto.experiment, name: "PBar1x4" } });
    const m = url.match(/scientific_objects\/([^/?]+)\/experiments/);
    if (m) return jsonResponse(200, { result: soExps[decodeURIComponent(m[1])] ?? [] });
    if (url.includes("?experiment=")) return jsonResponse(200, { result: { uri: "so-1", name: "PB001", rdf_type: "vocabulary:Plant", relations: rels } });
    if (url.includes("/core/scientific_objects/")) return jsonResponse(200, { result: { uri: "so-x", name: url.includes("so-2") ? "PB002" : "PB001" } });
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}
const linkPost = (base: string, items: any[]) => realFetch(`${base}/api/link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items }) });
const inPbar = [{ experiment: facDto.experiment, experiment_name: "PBar1x4" }, { experiment: "https://phis.pheno.no/id/experiment/other", experiment_name: "Other" }];

// ---------- a factor's unit: the unit's uri in the factor's exact_match (the pseudo-link) ----------
const UNIT = "https://phis.pheno.no/id/variable/unit.degreecelsius";
function unitStub(puts: any[], exactMatch: string[]) {
  return (async (url: string, init?: RequestInit) => {
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "t" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
    if (init?.method === "PUT") { puts.push(JSON.parse(String(init.body))); return jsonResponse(200, { result: FAC }); }
    if (url.includes("/core/scientific_objects?")) return jsonResponse(200, { result: [], metadata: { pagination: { totalCount: 0 } } });
    if (url.includes("/core/units?")) return jsonResponse(200, { result: [{ uri: UNIT, name: "DegreeCelsius" }] });
    if (url.includes("/core/units/")) return jsonResponse(200, { result: { uri: UNIT, name: "DegreeCelsius", symbol: "°C" } });
    if (url.includes("/core/variables?")) return jsonResponse(200, { result: [] });
    if (url.endsWith("/factors/other-factor")) return jsonResponse(200, { result: { ...facDto, uri: "other-factor", name: "Other", exact_match: ["http://example.org/ontology/term"] } });
    if (url.includes("/core/experiments/factors?")) return jsonResponse(200, { result: [{ uri: FAC, name: "Replicate" }, { uri: "other-factor", name: "Other" }] });
    if (url.includes(`/core/experiments/factors/${encodeURIComponent(FAC)}/experiments`)) return jsonResponse(200, { result: [{ uri: facDto.experiment, name: "PBar1x4" }] });
    if (url.includes(`/core/experiments/factors/${encodeURIComponent(FAC)}`)) return jsonResponse(200, { result: { ...facDto, exact_match: exactMatch } });
    if (url.includes(`/core/experiments/${encodeURIComponent(facDto.experiment)}`)) return jsonResponse(200, { result: { uri: facDto.experiment, name: "PBar1x4" } });
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}
const groupOf = (d: any, label: string) => d.relations.find((g: any) => g.label === label);

test("factor unit: the factor's page shows the unit named, other ontology terms in exact_match are not shown as units, and the unit's page lists the factors that use it", async () => {
  await withServer(async (base) => {
    globalThis.fetch = unitStub([], [UNIT, "http://example.org/ontology/term"]);
    const f = await (await realFetch(`${base}/api/node-detail?type=factor&id=${encodeURIComponent(FAC)}`)).json();
    assert.ok(f.relations, JSON.stringify(f));
    assert.deepEqual(groupOf(f, "Unit").items, [{ id: UNIT, type: "unit", label: "DegreeCelsius" }]);
    assert.equal(groupOf(f, "Unit").field, "exact_match", "unlinkable");
    const u = await (await realFetch(`${base}/api/node-detail?type=unit&id=${encodeURIComponent(UNIT)}`)).json();
    assert.deepEqual(groupOf(u, "Factors").items, [{ id: FAC, type: "factor", label: "Replicate" }], "the factor with a foreign term only is not listed");
    globalThis.fetch = unitStub([], ["http://example.org/ontology/term"]);
    const none = await (await realFetch(`${base}/api/node-detail?type=factor&id=${encodeURIComponent(FAC)}`)).json();
    assert.equal(groupOf(none, "Unit"), undefined, "no unit, no empty group");
  });
});

test("factor unit: linking a unit adds its uri to exact_match (keeping other terms and the levels), unlinking takes only that uri out", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    globalThis.fetch = unitStub(puts, ["http://example.org/ontology/term"]);
    const res = await linkPost(base, [{ type: "factor", id: FAC }, { type: "unit", id: UNIT }]);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(puts.length, 1);
    assert.deepEqual(puts[0].exact_match, ["http://example.org/ontology/term", UNIT]);
    assert.deepEqual(puts[0].levels.map((l: any) => l.name), ["1", "2"]);
    const puts2: any[] = [];
    globalThis.fetch = unitStub(puts2, ["http://example.org/ontology/term", UNIT]);
    const un = await realFetch(`${base}/api/node`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "factor", id: FAC, unlink: { field: "exact_match", uri: UNIT } }) });
    assert.equal(un.status, 200, await un.clone().text());
    assert.deepEqual(puts2[0].exact_match, ["http://example.org/ontology/term"]);
  });
});

test("link object + level: written on the level's own experiment (no question, even when the object is in two), adding beside the same factor's old level (PHIS allows several) and saying so", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    const rels = [
      { property: "vocabulary:hasFactorLevel", value: `${FAC}.1`, inverse: false },
      { property: "vocabulary:hasFactorLevel", value: "https://phis.pheno.no/id/factor/exp.group.a", inverse: false },
      { property: "vocabulary:hasGermplasm", value: "https://phis.pheno.no/id/germplasm/annika", inverse: false },
    ];
    globalThis.fetch = levelLinkStub([], puts, { "so-1": inPbar }, rels);
    const res = await linkPost(base, [{ type: "scientific_object", id: "so-1" }, { type: "factor_level", id: `${FAC}.2` }]);
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.needsExperiment, undefined);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].experiment, facDto.experiment);
    assert.deepEqual(puts[0].relations.map((r: any) => r.value).sort(), [`${FAC}.1`, `${FAC}.2`, "https://phis.pheno.no/id/factor/exp.group.a", "https://phis.pheno.no/id/germplasm/annika"].sort());
    assert.deepEqual(body.alsoHolds, [{ id: "so-1", levels: ["Replicate: 1"] }], "the old level of the same factor is reported, not removed");
  });
});

test("link object + level: an object not in the level's experiment is asked to be added there first (nothing written)", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    globalThis.fetch = levelLinkStub([], puts, { "so-1": inPbar, "so-2": [{ experiment: "https://phis.pheno.no/id/experiment/other", experiment_name: "Other" }] });
    const body = await (await linkPost(base, [{ type: "scientific_object", id: "so-1" }, { type: "scientific_object", id: "so-2" }, { type: "factor_level", id: `${FAC}.2` }])).json();
    assert.deepEqual(body.needsExperiment, { notInAny: [{ id: "so-2", label: "PB002" }], placeOptions: [{ id: facDto.experiment, type: "experiment", label: "PBar1x4" }] });
    assert.equal(puts.length, 0);
  });
});

test("create factor: name + experiment + levels (one per line -> [{name}]); no levels refused; with two experiments the first makes it and the second gets it linked in", async () => {
  await withServer(async (base) => {
    const posts: any[] = [];
    const puts: any[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "t" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (init?.method === "POST") { posts.push({ url, body: JSON.parse(String(init.body)) }); return jsonResponse(201, { result: [FAC] }); }
      if (init?.method === "PUT") { puts.push(JSON.parse(String(init.body))); return jsonResponse(200, { result: "e2" }); }
      if (url.endsWith("/core/experiments/e2")) return jsonResponse(200, { result: { uri: "e2", name: "E2", objective: "o", start_date: "2026-01-01", is_public: true, organisations: [], facilities: [], projects: [], scientific_supervisors: [], technical_supervisors: [], groups: [], factors: [] } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const create = (body: unknown) => realFetch(`${base}/api/create`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const exp = { type: "experiment", id: facDto.experiment };

    const ok = await create({ type: "factor", name: "Replicate", links: [exp], fields: { levels: "1\n 2 \n\n3" } });
    assert.equal(ok.status, 201);
    assert.deepEqual(posts[0].body, { name: "Replicate", experiment: facDto.experiment, levels: [{ name: "1" }, { name: "2" }, { name: "3" }] });
    assert.match(posts[0].url, /\/core\/experiments\/factors$/);

    const none = await create({ type: "factor", name: "X", links: [exp], fields: { levels: " \n " } });
    assert.equal(none.status, 400);
    assert.match((await none.json()).error, /Levels/);

    const two = await create({ type: "factor", name: "X", links: [exp, { type: "experiment", id: "e2" }], fields: { levels: "1" } });
    assert.equal(two.status, 201, await two.clone().text());
    assert.equal(posts.length, 2, "one factor is made, not one per experiment");
    assert.equal(posts[1].body.experiment, facDto.experiment, "PHIS takes one experiment on creation: the first");
    assert.equal(puts.length, 1);
    assert.deepEqual([puts[0].uri, puts[0].factors], ["e2", [FAC]], "the second experiment gets the new factor linked in");
  });
});

test("link object + level: two levels of one factor are both set (PHIS allows it)", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    globalThis.fetch = levelLinkStub([], puts, { "so-1": inPbar });
    const res = await linkPost(base, [{ type: "scientific_object", id: "so-1" }, { type: "factor_level", id: `${FAC}.1` }, { type: "factor_level", id: `${FAC}.2` }]);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(puts.length, 1);
    assert.deepEqual(puts[0].relations.map((r: any) => r.value).sort(), [`${FAC}.1`, `${FAC}.2`].sort());
  });
});

// ---------- a factor's level list (every change is a PUT of the whole factor) ----------
// A stateful factor: the PUT replaces its levels, minting `<factor>.<name>` for a level sent
// without a uri (as OpenSILEX does — probed 2026-10-01).
function levelListStub(puts: any[], calls: string[] = [], levels = facDto.levels) {
  let dto = { ...facDto, levels };
  return (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "t" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      puts.push(body);
      dto = { ...dto, levels: body.levels.map((l: any) => ({ uri: l.uri ?? `${FAC}.${l.name}`, name: l.name, description: null })) };
      return jsonResponse(200, { result: FAC });
    }
    const lv = url.match(/\/core\/experiments\/factors\/levels\/([^?]+)/);
    if (lv) {
      const l = dto.levels.find((x) => x.uri === decodeURIComponent(lv[1]));
      return l ? jsonResponse(200, { result: l }) : jsonResponse(404, { result: { message: "not found" } });
    }
    if (url.includes("/core/scientific_objects?") && url.includes("factor_levels=")) return jsonResponse(200, { result: [], metadata: { pagination: { totalCount: 20 } } });
    if (url.includes(`/core/experiments/factors/${encodeURIComponent(FAC)}/experiments`)) return jsonResponse(200, { result: [{ uri: facDto.experiment, name: "PBar1x4" }] });
    if (url.includes(`/core/experiments/factors/${encodeURIComponent(FAC)}`)) return jsonResponse(200, { result: dto });
    if (url.includes(`/core/experiments/${encodeURIComponent(facDto.experiment)}`)) return jsonResponse(200, { result: { uri: facDto.experiment, name: "PBar1x4" } });
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}
const nodePut = (base: string, body: unknown) => realFetch(`${base}/api/node`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("factor level rename: saves its factor with that level renamed (uri kept), the 'Replicate: ' prefix may be typed; a name the factor has is refused", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    globalThis.fetch = levelListStub(puts);
    const res = await nodePut(base, { type: "factor_level", id: `${FAC}.2`, name: "Replicate: 3" });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.label, "Replicate: 3");
    assert.equal(puts[0].name, "Replicate");
    assert.deepEqual(puts[0].levels, [{ uri: `${FAC}.1`, name: "1", description: null }, { uri: `${FAC}.2`, name: "3", description: null }]);

    const dup = await nodePut(base, { type: "factor_level", id: `${FAC}.2`, name: "1" });
    assert.equal(dup.status, 400);
    assert.match((await dup.json()).error, /Replicate already has a level named "1"/);
    assert.equal(puts.length, 1);
  });
});

test("factor level delete: rename/delete allowed, the confirm counts its objects, delete saves the factor without it; the last level is refused", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    const calls: string[] = [];
    globalThis.fetch = levelListStub(puts, calls);
    const d = await (await realFetch(`${base}/api/node-detail?type=factor_level&id=${encodeURIComponent(`${FAC}.2`)}`)).json();
    assert.deepEqual(d.actions, ["rename", "delete", "link"]);
    assert.equal(d.deleteRemovesLinks, true);
    assert.equal(d.deleteWarning, "It also removes it from 20 scientific objects in PBar1x4.");

    const res = await realFetch(`${base}/api/node?type=factor_level&id=${encodeURIComponent(`${FAC}.2`)}`, { method: "DELETE" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(puts[0].levels, [{ uri: `${FAC}.1`, name: "1", description: null }]);
    assert.ok(!calls.some((c) => c.startsWith("DELETE")));

    const last = await realFetch(`${base}/api/node?type=factor_level&id=${encodeURIComponent(`${FAC}.1`)}`, { method: "DELETE" });
    assert.equal(last.status, 400);
    assert.match((await last.json()).error, /at least one level — delete the factor instead/);
    assert.equal(puts.length, 1);
  });
});

test("create factor level: one factor selected, saved with the level added, answered as 'Replicate: 3'; a name it has or two factors refused", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    globalThis.fetch = levelListStub(puts);
    const create = (body: unknown) => realFetch(`${base}/api/create`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const fac = { type: "factor", id: FAC };

    const ok = await create({ type: "factor_level", name: " 3 ", links: [fac] });
    const body = await ok.json();
    assert.equal(ok.status, 201, JSON.stringify(body));
    assert.deepEqual(body, { id: `${FAC}.3`, type: "factor_level", label: "Replicate: 3", factor: FAC });
    assert.deepEqual(puts[0].levels.at(-1), { name: "3", description: null });
    assert.equal(puts[0].levels.length, 3);

    const dup = await create({ type: "factor_level", name: "REPLICATE: 2", links: [fac] });
    assert.equal(dup.status, 400);
    assert.match((await dup.json()).error, /already has a level named "2"/);

    const two = await create({ type: "factor_level", name: "4", links: [fac, { type: "factor", id: "f2" }] });
    assert.equal(two.status, 400);
    assert.equal(puts.length, 1);
  });
});

// ---------- germplasm: create, rename, delete, species/variety (probed on phis-test 2026-10-01) ----------
const GP = "https://phis.pheno.no/id/germplasm/";
const gRecords: Record<string, any> = {
  [`${GP}species.barley`]: { uri: `${GP}species.barley`, name: "Barley", rdf_type: "vocabulary:Species", species: null, variety: null, is_public: true },
  [`${GP}species.oat`]: { uri: `${GP}species.oat`, name: "Oat", rdf_type: "vocabulary:Species", species: null, variety: null, is_public: true },
  [`${GP}variety.annika`]: { uri: `${GP}variety.annika`, name: "Annika", rdf_type: "vocabulary:Variety", species: `${GP}species.barley`, species_name: "Barley", variety: null, is_public: true },
  [`${GP}variety.tiril`]: { uri: `${GP}variety.tiril`, name: "Tiril", rdf_type: "vocabulary:Variety", species: `${GP}species.oat`, species_name: "Oat", variety: null, is_public: true },
  [`${GP}accession.a1`]: { uri: `${GP}accession.a1`, name: "A1", rdf_type: "vocabulary:Accession", species: `${GP}species.barley`, variety: null, is_public: true },
};
// used: germplasm uri -> experiments it is in (through its plants); children found by species.
function germplasmStub(log: { puts: any[]; posts: any[]; deletes: string[] }, used: Record<string, string[]> = {}) {
  return (async (url: string, init?: RequestInit) => {
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "t" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
    if (init?.method === "PUT") { log.puts.push(JSON.parse(String(init.body))); return jsonResponse(200, { result: "ok" }); }
    if (init?.method === "POST") { log.posts.push(JSON.parse(String(init.body))); return jsonResponse(201, { result: [`${GP}new`] }); }
    if (init?.method === "DELETE") { log.deletes.push(decodeURIComponent(url.split("/core/germplasm/")[1])); return jsonResponse(200, { result: "ok" }); }
    const u = new URL(url);
    if (u.pathname.endsWith("/core/germplasm")) {
      const name = u.searchParams.get("name");
      const type = u.searchParams.get("rdf_type");
      const species = u.searchParams.get("species");
      const rows = Object.values(gRecords).filter((g) =>
        (!name || new RegExp(name, "i").test(g.name)) && (!type || g.rdf_type === type) && (!species || g.species === species));
      return jsonResponse(200, { result: rows });
    }
    const exps = url.match(/\/core\/germplasm\/([^/?]+)\/experiments/);
    if (exps) return jsonResponse(200, { result: (used[decodeURIComponent(exps[1])] ?? []).map((n) => ({ uri: `exp-${n}`, name: n })) });
    const one = url.match(/\/core\/germplasm\/([^/?]+)$/);
    if (one) { const g = gRecords[decodeURIComponent(one[1])]; return g ? jsonResponse(200, { result: g }) : jsonResponse(404, { result: { message: "nope" } }); }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}
const newLog = () => ({ puts: [] as any[], posts: [] as any[], deletes: [] as string[] });
const gq = (u: string) => encodeURIComponent(u);

test("germplasm: rename/delete/link allowed; delete is blocked (and refused) while it's on plants or has varieties/accessions, allowed when unused", async () => {
  await withServer(async (base) => {
    const log = newLog();
    globalThis.fetch = germplasmStub(log, { [`${GP}variety.annika`]: ["PBar1x4"] });
    const annika = await (await realFetch(`${base}/api/node-detail?type=germplasm&id=${gq(`${GP}variety.annika`)}`)).json();
    assert.deepEqual(annika.actions, ["rename", "delete", "link"]);
    assert.equal(annika.deleteBlocked, "is on scientific objects in PBar1x4. Remove it from them first.");
    const barley = await (await realFetch(`${base}/api/node-detail?type=germplasm&id=${gq(`${GP}species.barley`)}`)).json();
    assert.equal(barley.deleteBlocked, "has varieties or accessions: Annika, A1. Delete them or give them another species first.");
    const res = await realFetch(`${base}/api/node?type=germplasm&id=${gq(`${GP}variety.annika`)}`, { method: "DELETE" });
    assert.equal(res.status, 409);
    const tiril = await (await realFetch(`${base}/api/node-detail?type=germplasm&id=${gq(`${GP}variety.tiril`)}`)).json();
    assert.equal(tiril.deleteBlocked, undefined);
    assert.equal((await realFetch(`${base}/api/node?type=germplasm&id=${gq(`${GP}variety.tiril`)}`, { method: "DELETE" })).status, 200);
    assert.deepEqual(log.deletes, [`${GP}variety.tiril`]);
  });
});

test("create germplasm: public, the picked type; a variety/accession needs a species, a species takes none; the same name for that type is refused", async () => {
  await withServer(async (base) => {
    const log = newLog();
    globalThis.fetch = germplasmStub(log);
    const create = (body: unknown) => realFetch(`${base}/api/create`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    const v = await create({ type: "germplasm", name: "Fager", links: [], fields: { rdf_type: "vocabulary:Variety", species: `${GP}species.barley` } });
    assert.equal(v.status, 201, await v.clone().text());
    assert.deepEqual(log.posts[0], { name: "Fager", rdf_type: "vocabulary:Variety", species: `${GP}species.barley`, is_public: true });
    const s = await create({ type: "germplasm", name: "Rye", links: [], fields: { rdf_type: "vocabulary:Species", species: `${GP}species.barley` } });
    assert.equal(s.status, 201);
    assert.deepEqual(log.posts[1], { name: "Rye", rdf_type: "vocabulary:Species", is_public: true });

    const noSpecies = await create({ type: "germplasm", name: "X", links: [], fields: { rdf_type: "vocabulary:Accession" } });
    assert.equal(noSpecies.status, 400);
    assert.match((await noSpecies.json()).error, /An accession needs a species/);
    const dup = await create({ type: "germplasm", name: "annika", links: [], fields: { rdf_type: "vocabulary:Variety", species: `${GP}species.barley` } });
    assert.equal(dup.status, 400);
    assert.match((await dup.json()).error, /There is already a variety named "Annika"/);
    const badType = await create({ type: "germplasm", name: "X", links: [], fields: { rdf_type: "vocabulary:SeedLot", species: `${GP}species.barley` } });
    assert.equal(badType.status, 400);
    assert.equal(log.posts.length, 2);
  });
});

test("germplasm rename keeps species and visibility; a name another germplasm of that type has is refused", async () => {
  await withServer(async (base) => {
    const log = newLog();
    globalThis.fetch = germplasmStub(log);
    const ok = await nodePut(base, { type: "germplasm", id: `${GP}variety.annika`, name: "Annika 2" });
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal(log.puts[0].name, "Annika 2");
    assert.equal(log.puts[0].species, `${GP}species.barley`);
    assert.equal(log.puts[0].is_public, true);
    const same = await nodePut(base, { type: "germplasm", id: `${GP}variety.annika`, name: "ANNIKA" });
    assert.equal(same.status, 200, "its own name in another case is fine");
    const dup = await nodePut(base, { type: "germplasm", id: `${GP}variety.annika`, name: "Tiril" });
    assert.equal(dup.status, 400);
    assert.match((await dup.json()).error, /There is already a variety named "Tiril"/);
    assert.equal(log.puts.length, 2);
  });
});

test("link germplasm + germplasm: a species is set on varieties/accessions, a variety on accessions (with its species); two species, or two varieties, are refused", async () => {
  await withServer(async (base) => {
    const log = newLog();
    globalThis.fetch = germplasmStub(log);
    const g = (k: string) => ({ type: "germplasm", id: `${GP}${k}` });

    const r1 = await linkPost(base, [g("species.oat"), g("variety.annika"), g("accession.a1")]);
    const b1 = await r1.json();
    assert.equal(r1.status, 200, JSON.stringify(b1));
    assert.equal(b1.linkedPairs, 2);
    assert.deepEqual(log.puts.map((p) => [p.uri, p.species, p.variety]), [[`${GP}variety.annika`, `${GP}species.oat`, null], [`${GP}accession.a1`, `${GP}species.oat`, null]]);

    log.puts.length = 0;
    const r2 = await linkPost(base, [g("accession.a1"), g("variety.tiril")]);
    assert.equal(r2.status, 200);
    assert.deepEqual(log.puts.map((p) => [p.uri, p.species, p.variety]), [[`${GP}accession.a1`, `${GP}species.oat`, `${GP}variety.tiril`]]);

    log.puts.length = 0;
    const r3 = await linkPost(base, [g("species.barley"), g("variety.annika")]);
    assert.deepEqual(await r3.json(), { ok: true, linkedPairs: 0, alreadyLinked: 1 });
    assert.equal(log.puts.length, 0);

    const two = await linkPost(base, [g("species.barley"), g("species.oat"), g("variety.annika")]);
    assert.equal(two.status, 400);
    assert.match((await two.json()).error, /one species or variety/);
    const peers = await linkPost(base, [g("variety.annika"), g("variety.tiril")]);
    assert.equal(peers.status, 400);
    assert.equal(log.puts.length, 0);
  });
});

test("germplasm rows and chips carry their kind (species / variety / accession) so the page can say what a link sets", async () => {
  await withServer(async (base) => {
    globalThis.fetch = germplasmStub(newLog());
    const rows = await (await realFetch(`${base}/api/germplasm`)).json();
    assert.equal(rows.find((r: any) => r.label === "Annika").kind, "variety");
    assert.equal(rows.find((r: any) => r.label === "Barley").kind, "species");
    const d = await (await realFetch(`${base}/api/node-detail?type=germplasm&id=${gq(`${GP}variety.annika`)}`)).json();
    assert.equal(d.relations.find((r: any) => r.label === "Species").items[0].kind, "species");
  });
});

// ---------- people: persons, accounts, groups, profiles (read-only pages, probed on phis-test 2026-10-01) ----------
const SEC = "https://phis.pheno.no/id/";
const P_ANNA = "https://orcid.org/0000-0001";
const A_ANNA = `${SEC}user/account.anna`;
const A_BOB = `${SEC}user/account.bob`;
const G_RES = `${SEC}group/researchers`;
const PR_RES = `${SEC}profile/researcher_profile`;
const people = {
  persons: [{ uri: P_ANNA, first_name: "Anna", last_name: "Berg", email: "anna@uit.no", affiliation: "UiT", orcid: P_ANNA, account: A_ANNA }],
  accounts: [
    { uri: A_ANNA, email: "anna@uit.no", admin: false, enable: true, linked_person: P_ANNA, person_first_name: "Anna", person_last_name: "Berg" },
    { uri: A_BOB, email: "bob@nmbu.no", admin: true, enable: false, linked_person: null, person_first_name: null, person_last_name: null },
  ],
  groups: [{ uri: G_RES, name: "Researchers", description: "Authenticated users", user_profiles: [
    { user_uri: A_ANNA, user_name: "anna@uit.no", profile_uri: PR_RES, profile_name: "Researcher profile" },
    { user_uri: A_BOB, user_name: "bob@nmbu.no", profile_uri: PR_RES, profile_name: "Researcher profile" },
  ] }],
  profiles: [{ uri: PR_RES, name: "Researcher profile", credentials: ["germplasm-access", "data-modification"] }],
  experiments: [
    { uri: "exp-1", name: "PBar1x4", scientific_supervisors: [P_ANNA], technical_supervisors: [], groups: [{ uri: G_RES, name: "Researchers" }] },
    { uri: "exp-2", name: "Other", scientific_supervisors: [], technical_supervisors: [P_ANNA], groups: [] },
  ],
  projects: [{ uri: "proj-1", name: "TraitFinder", coordinators: [{ uri: P_ANNA, name: "Anna Berg" }], scientific_contacts: [], administrative_contacts: [] }],
  germplasm: [{ uri: "g-1", name: "Annika", groups: [{ uri: G_RES, name: "Researchers" }] }],
};
function peopleStub() {
  return (async (url: string) => {
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "t" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname.replace(/^.*\/rest/, ""));
    const list = (rows: unknown[]) => jsonResponse(200, { result: rows, metadata: { pagination: { totalCount: rows.length } } });
    const one = (rows: any[], id: string) => { const r = rows.find((x) => x.uri === id); return r ? jsonResponse(200, { result: r }) : jsonResponse(404, { result: { message: "nope" } }); };
    let m;
    if ((m = path.match(/^\/security\/accounts\/(.+)\/groups$/))) return list(people.groups.filter((g) => g.user_profiles.some((p) => p.user_uri === m[1])).map(({ uri, name }) => ({ uri, name })));
    for (const kind of ["persons", "accounts", "groups", "profiles"] as const) {
      if (path === `/security/${kind}`) return list(people[kind]);
      if ((m = path.match(new RegExp(`^/security/${kind}/(.+)$`)))) return one(people[kind], m[1]);
    }
    if (path === "/core/experiments") return list(people.experiments.map(({ uri, name }) => ({ uri, name })));
    if ((m = path.match(/^\/core\/experiments\/(.+)$/))) return one(people.experiments, m[1]);
    if (path === "/core/projects") return list(people.projects);
    if (path === "/core/devices") return list([{ uri: "dev:1", name: "Camera", person_in_charge: P_ANNA }, { uri: "dev:2", name: "Unowned camera", person_in_charge: null }]);
    if (path === "/core/germplasm") return list(people.germplasm);
    if (path === "/core/organisations" || path === "/core/sites") return list([]);
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}
const detailOf = async (base: string, type: string, id: string) => (await realFetch(`${base}/api/node-detail?type=${type}&id=${encodeURIComponent(id)}`)).json();
const groupItems = (d: any, label: string) => d.relations.find((r: any) => r.label === label)?.items.map((i: any) => [i.type, i.label]);

test("person page: read-only; facts (email, affiliation, ORCID); its account, the experiments it supervises (both kinds) and its projects (by role)", async () => {
  await withServer(async (base) => {
    globalThis.fetch = peopleStub();
    const d = await detailOf(base, "person", P_ANNA);
    assert.deepEqual(d.actions, ["rename", "link"], "a person can be renamed and linked (into experiments or projects, or to an account), not deleted: PHIS has no delete");
    assert.deepEqual(d.facts, [{ label: "Email", value: "anna@uit.no" }, { label: "Affiliation", value: "UiT" }, { label: "ORCID", value: P_ANNA }]);
    assert.deepEqual(groupItems(d, "Account"), [["account", "Anna Berg"]]);
    assert.deepEqual(groupItems(d, "Scientific supervisor of"), [["experiment", "PBar1x4"]]);
    assert.deepEqual(groupItems(d, "Technical supervisor of"), [["experiment", "Other"]]);
    assert.deepEqual(groupItems(d, "Coordinator of"), [["project", "TraitFinder"]]);
    assert.deepEqual(groupItems(d, "In charge of"), [["device", "Camera"]], "the devices that name this person as their person in charge");
    assert.equal(groupItems(d, "Scientific contact of"), undefined, "empty roles are left out");
  });
});

test("account page: facts (email, admin, enabled); its person and its groups with the role in each; the label falls back to the email", async () => {
  await withServer(async (base) => {
    globalThis.fetch = peopleStub();
    const d = await detailOf(base, "account", A_ANNA);
    assert.deepEqual(d.actions, ["link"]);
    assert.deepEqual(d.facts, [{ label: "Email", value: "anna@uit.no" }, { label: "Admin", value: "no" }, { label: "Enabled", value: "yes" }]);
    assert.deepEqual(groupItems(d, "Person"), [["person", "Anna Berg"]]);
    assert.deepEqual(groupItems(d, "Groups"), [["group", "Researchers · Researcher profile"]]);
    const rows = await (await realFetch(`${base}/api/accounts`)).json();
    assert.deepEqual(rows.map((r: any) => [r.type, r.label]), [["account", "Anna Berg"], ["account", "bob@nmbu.no"]]);
  });
});

test("group page: members with their profile; the experiments and germplasm shared with it", async () => {
  await withServer(async (base) => {
    globalThis.fetch = peopleStub();
    const d = await detailOf(base, "group", G_RES);
    assert.deepEqual(d.actions, ["rename", "delete", "link"]);
    assert.deepEqual(d.facts, [{ label: "Description", value: "Authenticated users" }]);
    assert.deepEqual(groupItems(d, "Members"), [["account", "Anna Berg · Researcher profile"], ["account", "bob@nmbu.no · Researcher profile"]]);
    assert.deepEqual(groupItems(d, "Shared experiments"), [["experiment", "PBar1x4"]]);
    assert.deepEqual(groupItems(d, "Shared germplasm"), [["germplasm", "Annika"]]);
  });
});

test("profile page: its rights as a fact; the groups that use it", async () => {
  await withServer(async (base) => {
    globalThis.fetch = peopleStub();
    const d = await detailOf(base, "profile", PR_RES);
    assert.deepEqual(d.actions, ["rename", "delete"]);
    assert.deepEqual(d.facts, [{ label: "Rights", value: "2" }], "the rights themselves are ticked in the editor, not listed as a sentence");
    assert.match(d.deleteBlocked, /^is the profile of 2 people in Researchers, and deleting it would silently remove them from that group\. Give them another profile first/);
    assert.deepEqual(groupItems(d, "Used in groups"), [["group", "Researchers"]]);
    assert.deepEqual((await (await realFetch(`${base}/api/groups`)).json()).map((r: any) => r.label), ["Researchers"]);
    assert.deepEqual((await (await realFetch(`${base}/api/profiles`)).json()).map((r: any) => r.label), ["Researcher profile"]);
  });
});

// ---------- devices and moves (probed on phis-test 2026-10-01) ----------
const DEV = "https://phis.pheno.no/id/device/specim_fx10e";
const DEV2 = "https://phis.pheno.no/id/device/nikon_z6iii";
const FAC1 = "https://phis.pheno.no/id/organization/facility.holt_br_1";
const FAC2 = "https://phis.pheno.no/id/organization/facility.holt_pt";
const MV_OLD = "https://phis.pheno.no/set/event/m-old";
const MV_NEW = "https://phis.pheno.no/set/event/m-new";
function deviceStub(log: { puts: any[]; posts: { url: string; body: any }[]; deletes: string[] }) {
  const devices: Record<string, any> = {
    [DEV]: { uri: DEV, name: "Specim FX10e", rdf_type: "vocabulary:HyperspectralCamera", rdf_type_name: "hyperspectral camera", brand: "Specim", constructor_model: "FX10e", serial_number: "S-1", person_in_charge: "https://orcid.org/1", start_up: "2022-09-01", removal: null, relations: [] },
    [DEV2]: { uri: DEV2, name: "Nikon Z6III", rdf_type: "vocabulary:RGBCamera", rdf_type_name: "RGB camera", brand: "Nikon", relations: [] },
  };
  const moves: Record<string, any> = {
    [MV_OLD]: { uri: MV_OLD, rdf_type: "oeev:Move", rdf_type_name: "Move", end: "2022-09-12T22:00Z", description: "Installed", targets: [DEV], location: { from: null, to: FAC2 } },
    [MV_NEW]: { uri: MV_NEW, rdf_type: "oeev:Move", rdf_type_name: "Move", end: "2023-05-01T10:00Z", description: "Moved to the lab", targets: [DEV], location: { from: FAC2, to: FAC1 } },
  };
  const facilities: Record<string, any> = { [FAC1]: { uri: FAC1, name: "HOLT_BR_1", organizations: [], sites: [], devices: [] }, [FAC2]: { uri: FAC2, name: "HOLT_PT", organizations: [], sites: [], devices: [] } };
  return (async (url: string, init?: RequestInit) => {
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "t" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname.replace(/^.*\/rest/, ""));
    if (init?.method === "PUT") { log.puts.push(JSON.parse(String(init.body))); return jsonResponse(200, { result: "ok" }); }
    if (init?.method === "POST") { const body = JSON.parse(String(init.body)); log.posts.push({ url: path, body }); return jsonResponse(201, { result: path.includes("moves") ? ["https://phis.pheno.no/set/event/m-made"] : "https://phis.pheno.no/id/device/zz_made" }); }
    if (init?.method === "DELETE") { log.deletes.push(path); return jsonResponse(200, { result: "ok" }); }
    const list = (rows: unknown[]) => jsonResponse(200, { result: rows, metadata: { pagination: { totalCount: rows.length } } });
    let m;
    if (path === "/core/events") { const t = u.searchParams.get("target"); return list(Object.values(moves).filter((mv) => !t || mv.targets.includes(t)).map(({ location, ...rest }) => rest)); }
    if ((m = path.match(/^\/core\/events\/moves\/(.+)$/))) return moves[m[1]] ? jsonResponse(200, { result: moves[m[1]] }) : jsonResponse(404, { result: { message: "nope" } });
    if ((m = path.match(/^\/core\/events\/(?!moves\/)(.+)$/))) return moves[m[1]] ? jsonResponse(200, { result: moves[m[1]] }) : jsonResponse(404, { result: { message: "nope" } });
    if (path === "/core/facilities") return list(Object.values(facilities));
    if (path === "/core/devices") {
      const f = u.searchParams.get("facility"), name = u.searchParams.get("name");
      return list(Object.values(devices).filter((d) => (!f || (f === FAC1 && d.uri === DEV)) && (!name || new RegExp(name, "i").test(d.name))));
    }
    if ((m = path.match(/^\/core\/devices\/(.+)$/))) return jsonResponse(200, { result: devices[m[1]] });
    if ((m = path.match(/^\/core\/facilities\/(.+)$/))) return jsonResponse(200, { result: facilities[m[1]] });
    if ((m = path.match(/^\/security\/persons\/(.+)$/))) return jsonResponse(200, { result: { uri: m[1], first_name: "Marius", last_name: "Klemetsen" } });
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}
const devLog = () => ({ puts: [] as any[], posts: [] as { url: string; body: any }[], deletes: [] as string[] });

test("device page: facts; location from its latest move; person in charge; history newest first; deleting it takes its moves (said in the confirm)", async () => {
  await withServer(async (base) => {
    const log = devLog();
    globalThis.fetch = deviceStub(log);
    const d = await detailOf(base, "device", DEV);
    assert.deepEqual(d.actions, ["rename", "delete", "link"]);
    assert.deepEqual(d.facts, [{ label: "Type", value: "hyperspectral camera" }, { label: "Brand", value: "Specim" }, { label: "Model", value: "FX10e" }, { label: "Serial number", value: "S-1" }, { label: "In use since", value: "2022-09-01" }]);
    assert.deepEqual(groupItems(d, "Location"), [["facility", "HOLT_BR_1"]]);
    assert.deepEqual(groupItems(d, "Person in charge"), [["person", "Marius Klemetsen"]]);
    assert.deepEqual(groupItems(d, "History"), [["event", "2023-05-01 · moved to HOLT_BR_1"], ["event", "2022-09-12 · moved to HOLT_PT"]]);
    assert.equal(d.deleteWarning, "Its 2 moves are deleted with it.");
    assert.equal((await realFetch(`${base}/api/node?type=device&id=${encodeURIComponent(DEV)}`, { method: "DELETE" })).status, 200);
    assert.deepEqual(log.deletes, [`/core/events/moves/${MV_OLD}`, `/core/events/moves/${MV_NEW}`, `/core/devices/${DEV}`].sort().filter((x) => x.includes("moves")).concat([`/core/devices/${DEV}`]));
  });
});

test("move page: date and description; its device, from and to; delete only", async () => {
  await withServer(async (base) => {
    const log = devLog();
    globalThis.fetch = deviceStub(log);
    const d = await detailOf(base, "event", MV_NEW);
    assert.deepEqual(d.actions, ["delete"]);
    assert.deepEqual(d.facts, [{ label: "Kind", value: "Move" }, { label: "Date", value: "2023-05-01" }, { label: "Description", value: "Moved to the lab" }]);
    assert.deepEqual(groupItems(d, "Devices"), [["device", "Specim FX10e"]]);
    assert.deepEqual(groupItems(d, "To"), [["facility", "HOLT_BR_1"]]);
    assert.deepEqual(groupItems(d, "From"), [["facility", "HOLT_PT"]]);
    assert.equal((await realFetch(`${base}/api/node?type=event&id=${encodeURIComponent(MV_NEW)}`, { method: "DELETE" })).status, 200);
    assert.deepEqual(log.deletes, [`/core/events/moves/${MV_NEW}`]);
  });
});

test("facility page lists the devices located there, and its delete is blocked while any are", async () => {
  await withServer(async (base) => {
    const log = devLog();
    globalThis.fetch = deviceStub(log);
    const d = await detailOf(base, "facility", FAC1);
    assert.deepEqual(groupItems(d, "Devices located here"), [["device", "Specim FX10e"]]);
    assert.equal(d.deleteBlocked, "has devices located here: Specim FX10e. Move them to another facility first.");
    assert.equal((await realFetch(`${base}/api/node?type=facility&id=${encodeURIComponent(FAC1)}`, { method: "DELETE" })).status, 409);
    assert.equal((await detailOf(base, "facility", FAC2)).deleteBlocked, undefined);
  });
});

test("create device: type + optional brand/model/serial; a taken name is refused; from a selected facility it is moved there today", async () => {
  await withServer(async (base) => {
    const log = devLog();
    globalThis.fetch = deviceStub(log);
    const create = (body: unknown) => realFetch(`${base}/api/create`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const ok = await create({ type: "device", name: "ZZ cam", links: [], fields: { rdf_type: "vocabulary:RGBCamera", brand: "Nikon" } });
    assert.equal(ok.status, 201, await ok.clone().text());
    assert.deepEqual(log.posts[0], { url: "/core/devices", body: { name: "ZZ cam", rdf_type: "vocabulary:RGBCamera", brand: "Nikon" } });
    const dup = await create({ type: "device", name: "specim fx10E", links: [], fields: { rdf_type: "vocabulary:RGBCamera" } });
    assert.equal(dup.status, 400);
    assert.match((await dup.json()).error, /There is already a device named "Specim FX10e"/);
    const inFac = await create({ type: "device", name: "ZZ cam 2", links: [{ type: "facility", id: FAC2 }], fields: { rdf_type: "vocabulary:RGBCamera" } });
    assert.equal(inFac.status, 201, await inFac.clone().text());
    const mv = log.posts.find((p) => p.url === "/core/events/moves")!;
    assert.deepEqual({ ...mv.body[0], end: mv.body[0].end.slice(0, 10) }, { rdf_type: "oeev:Move", is_instant: true, end: new Date().toISOString().slice(0, 10), targets: ["https://phis.pheno.no/id/device/zz_made"], to: FAC2, targets_positions: [] });
  });
});

test("link device + facility = a move on the given date; a device already there is counted, not moved; two facilities refused", async () => {
  await withServer(async (base) => {
    const log = devLog();
    globalThis.fetch = deviceStub(log);
    const post = (items: any[], date?: string) => realFetch(`${base}/api/link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items, ...(date ? { date } : {}) }) });
    const r = await post([{ type: "device", id: DEV2 }, { type: "device", id: DEV }, { type: "facility", id: FAC2 }], "2026-09-01");
    assert.deepEqual(await r.json(), { ok: true, linkedPairs: 2, alreadyLinked: 0 });
    assert.deepEqual(log.posts.map((p) => [p.url, p.body[0].targets, p.body[0].to, p.body[0].end]), [["/core/events/moves", [DEV2], FAC2, "2026-09-01T12:00:00Z"], ["/core/events/moves", [DEV], FAC2, "2026-09-01T12:00:00Z"]]);
    log.posts.length = 0;
    const same = await post([{ type: "device", id: DEV }, { type: "facility", id: FAC1 }], "2026-10-01");
    assert.deepEqual(await same.json(), { ok: true, linkedPairs: 0, alreadyLinked: 1 });
    assert.equal(log.posts.length, 0);
    const two = await post([{ type: "device", id: DEV }, { type: "facility", id: FAC1 }, { type: "facility", id: FAC2 }], "2026-09-01");
    assert.equal(two.status, 400);
    assert.match((await two.json()).error, /one facility/);
  });
});

test("GET /api/node-detail for an experiment adds its structure: variables with counts, plants per factor level, unset and 'other' objects", async () => {
  await withServer(async (base) => {
    const so = (n: string) => ({ uri: `so-${n}`, name: n });
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (url.includes("/core/data/count")) return jsonResponse(200, { result: url.includes("variables=var-1") ? 5 : 3 });
      if (url.includes("/core/experiments/exp-1/variables")) return jsonResponse(200, { result: [{ uri: "var-2", name: "Leaf area" }, { uri: "var-1", name: "Height" }] });
      if (/\/core\/experiments\/factors\/[^/]+\/experiments/.test(url)) return jsonResponse(200, { result: [{ uri: "exp-1", name: "Trial" }] });
      if (url.includes("/core/experiments/exp-1/species")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/experiments/exp-1/factors")) return jsonResponse(200, { result: [
        { uri: "fac-g", name: "GroupID", experiment: "exp-1", levels: [{ uri: "lv-g1", name: "1" }, { uri: "lv-g2", name: "2" }] },
        { uri: "fac-r", name: "Replicate", experiment: "exp-1", levels: [{ uri: "lv-r1", name: "1" }] },
      ] });
      if (url.includes("factor_levels=lv-g1")) return jsonResponse(200, { result: [so("p2"), so("p1")] });
      if (url.includes("factor_levels=lv-g2")) return jsonResponse(200, { result: [so("p3")] });
      if (url.includes("factor_levels=lv-r1")) return jsonResponse(200, { result: [so("p1"), so("p2")] });
      if (url.includes("/core/scientific_objects?experiment=exp-1&page_size=500")) return jsonResponse(200, { result: [so("p1"), so("p2"), so("p3"), so("t1")], metadata: { pagination: { totalCount: 4 } } });
      if (url.endsWith("/core/experiments/exp-1")) return jsonResponse(200, { result: { uri: "exp-1", name: "Trial" } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/node-detail?type=experiment&id=exp-1`);
    assert.equal(res.status, 200);
    const { structure } = await res.json();
    assert.equal(structure.truncated, false);
    assert.deepEqual(structure.variables, [{ id: "var-1", label: "Height", count: 5 }, { id: "var-2", label: "Leaf area", count: 3 }], "sorted by name, counted per variable");
    const g = structure.factors.find((f: any) => f.label === "GroupID");
    assert.deepEqual(g.levels.map((l: any) => [l.label, l.plants.map((p: any) => p.label)]), [["GroupID: 1", ["p1", "p2"]], ["GroupID: 2", ["p3"]]], "levels and plants in natural order");
    assert.deepEqual(g.levels[0], { id: "lv-g1", type: "factor_level", label: "GroupID: 1", factor: "fac-g", plants: [{ id: "so-p1", label: "p1" }, { id: "so-p2", label: "p2" }] });
    assert.deepEqual(g.unset, [], "every plant with a level somewhere has one in GroupID");
    const r = structure.factors.find((f: any) => f.label === "Replicate");
    assert.deepEqual(r.unset.map((p: any) => p.label), ["p3"], "p3 has a GroupID but no Replicate");
    assert.deepEqual(structure.other.map((p: any) => p.label), ["t1"], "the tray is in no factor at all");
  });
});

test("an experiment with no factors puts every object in 'other'; a cut-off object list is flagged", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (url.includes("/core/experiments/exp-2/variables")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/experiments/exp-2/species")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/experiments/exp-2/factors")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/scientific_objects?experiment=exp-2&page_size=500")) return jsonResponse(200, { result: [{ uri: "so-a", name: "A" }], metadata: { pagination: { totalCount: 900 } } });
      if (url.endsWith("/core/experiments/exp-2")) return jsonResponse(200, { result: { uri: "exp-2", name: "Plain" } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const { structure } = await (await realFetch(`${base}/api/node-detail?type=experiment&id=exp-2`)).json();
    assert.deepEqual(structure.variables, []);
    assert.deepEqual(structure.factors, []);
    assert.deepEqual(structure.other, [{ id: "so-a", label: "A" }]);
    assert.equal(structure.truncated, true, "900 objects exist, 1 came back");
  });
});

test("an experiment's page still loads, without its structure, when PHIS can't answer the structure queries", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (url.includes("/core/experiments/exp-3/variables")) return jsonResponse(500, { message: "boom" });
      if (url.includes("/core/experiments/exp-3/factors")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/experiments/exp-3/species")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/scientific_objects?experiment=exp-3")) return jsonResponse(200, { result: [{ uri: "so-a", name: "A" }] });
      if (url.endsWith("/core/experiments/exp-3")) return jsonResponse(200, { result: { uri: "exp-3", name: "Trial" } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const res = await realFetch(`${base}/api/node-detail?type=experiment&id=exp-3`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.structure, undefined, "no structure sent");
    assert.deepEqual(body.relations.find((r: any) => r.label === "Scientific objects").items.map((i: any) => i.label), ["A"], "the flat list is still there");
  });
});

test("structure: a cut-off level list is flagged too, because its plants would show under the wrong box", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (url.includes("/core/experiments/exp-4/variables")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/experiments/exp-4/species")) return jsonResponse(200, { result: [] });
      if (/\/core\/experiments\/factors\/[^/]+\/experiments/.test(url)) return jsonResponse(200, { result: [{ uri: "exp-4", name: "Trial" }] });
      if (url.includes("/core/experiments/exp-4/factors")) return jsonResponse(200, { result: [{ uri: "fac-g", name: "G", experiment: "exp-4", levels: [{ uri: "lv-1", name: "1" }] }] });
      if (url.includes("factor_levels=lv-1")) return jsonResponse(200, { result: [{ uri: "so-a", name: "A" }], metadata: { pagination: { totalCount: 900 } } });
      if (url.includes("/core/scientific_objects?experiment=exp-4")) return jsonResponse(200, { result: [{ uri: "so-a", name: "A" }], metadata: { pagination: { totalCount: 1 } } });
      if (url.endsWith("/core/experiments/exp-4")) return jsonResponse(200, { result: { uri: "exp-4", name: "Trial" } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const { structure } = await (await realFetch(`${base}/api/node-detail?type=experiment&id=exp-4`)).json();
    assert.equal(structure.truncated, true, "the level has 900 plants, 1 came back");
  });
});

test("structure: PHIS is asked for the per-variable counts a few at a time, not all at once", async () => {
  await withServer(async (base) => {
    let inFlight = 0, peak = 0;
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (url.includes("/core/data/count")) {
        inFlight++; peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        return jsonResponse(200, { result: 1 });
      }
      if (url.includes("/core/experiments/exp-5/variables")) return jsonResponse(200, { result: Array.from({ length: 12 }, (_, i) => ({ uri: `var-${i}`, name: `V${i}` })) });
      if (url.includes("/core/experiments/exp-5/species")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/experiments/exp-5/factors")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/scientific_objects?experiment=exp-5")) return jsonResponse(200, { result: [] });
      if (url.endsWith("/core/experiments/exp-5")) return jsonResponse(200, { result: { uri: "exp-5", name: "Trial" } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const { structure } = await (await realFetch(`${base}/api/node-detail?type=experiment&id=exp-5`)).json();
    assert.equal(structure.variables.length, 12);
    assert.ok(peak <= 4, `at most 4 counts at once, saw ${peak}`);
  });
});

test("GET /api/experiment-overview: one variable's values for every plant of an experiment, scans aligned; bad requests are refused", async () => {
  await withServer(async (base) => {
    let searchUrl = "", searchBody: unknown = null;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (url.includes("/core/data/search")) {
        searchUrl = url; searchBody = JSON.parse(String(init?.body));
        return jsonResponse(200, { result: [
          { date: "2025-10-22T12:54:51.000+0200", target: "so-p1", variable: "var-1", value: 10 },
          { date: "2025-10-22T13:10:00.000+0200", target: "so-p2", variable: "var-1", value: 20 },
          { date: "2025-10-23T08:00:00.000+0200", target: "so-p1", variable: "var-1", value: 12 },
        ] });
      }
      if (url.includes("/core/variables/by_uris")) return jsonResponse(200, { result: [{ uri: "var-1", name: "Height", unit: { uri: "unit-mm", name: "millimeter" } }] });
      if (url.includes("/core/units/unit-mm")) return jsonResponse(200, { result: { symbol: "mm" } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const res = await realFetch(`${base}/api/experiment-overview?experiment=exp-1&variable=var-1`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.match(searchUrl, /experiments=exp-1/);
    assert.match(searchUrl, /variables=var-1/);
    assert.deepEqual(searchBody, [], "no target filter: every plant of the experiment");
    assert.deepEqual(body.variable, { id: "var-1", name: "Height", unit: "mm" });
    assert.deepEqual(body.columns, [{ key: "2025-10-22", times: ["12:54", "13:10"] }, { key: "2025-10-23", times: ["08:00"] }]);
    assert.deepEqual(body.plants, [
      { id: "so-p1", values: [{ v: 10, at: "12:54" }, { v: 12, at: "08:00" }] },
      { id: "so-p2", values: [{ v: 20, at: "13:10" }, null] },
    ]);

    const bad = await realFetch(`${base}/api/experiment-overview?experiment=exp-1`);
    assert.equal(bad.status, 400);
  });
});

test("GET /api/experiment-overview: an experiment with no values for the variable answers with empty lists", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/data/search")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/variables/by_uris")) return jsonResponse(200, { result: [{ uri: "var-9", name: "Empty" }] });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const body = await (await realFetch(`${base}/api/experiment-overview?experiment=exp-1&variable=var-9`)).json();
    assert.deepEqual(body.columns, []);
    assert.deepEqual(body.plants, []);
    assert.equal(body.variable.name, "Empty");
  });
});

test("the page carries the chart maths inline (no export keyword left, functions present)", async () => {
  await withServer(async (base) => {
    const html = await (await nativeFetch(`${base}/`)).text();
    assert.match(html, /function meanSd\(/);
    assert.match(html, /function arrangeCharts\(/);
    assert.doesNotMatch(html, /^export function meanSd/m);
  });
});

test("experiment-overview: one plant measured twice in a day keeps the day columns (its latest value counts); many such days switch to minute columns", async () => {
  await withServer(async (base) => {
    const mk = (rows: unknown[]) => (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/data/search")) return jsonResponse(200, { result: rows });
      if (url.includes("/core/variables/by_uris")) return jsonResponse(200, { result: [{ uri: "var-1", name: "H" }] });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    // 12 plants x 2 days, plus one extra value for p0 on day 1 (1 duplicate among 24 plant-days)
    const base12 = Array.from({ length: 12 }, (_, i) => [
      { date: `2025-10-22T10:${String(i).padStart(2, "0")}:00.000+0200`, target: `p${i}`, variable: "var-1", value: i },
      { date: `2025-10-23T10:${String(i).padStart(2, "0")}:00.000+0200`, target: `p${i}`, variable: "var-1", value: 100 + i },
    ]).flat();
    globalThis.fetch = mk([...base12, { date: "2025-10-22T15:00:00.000+0200", target: "p0", variable: "var-1", value: 50 }]);
    let body = await (await realFetch(`${base}/api/experiment-overview?experiment=e&variable=var-1`)).json();
    assert.deepEqual(body.columns.map((c: any) => c.key), ["2025-10-22", "2025-10-23"], "still one column per day");
    assert.equal(body.plants.find((p: any) => p.id === "p0").values[0].v, 50, "the later value of that day is the one kept");
    assert.equal(body.plants.length, 12);

    // every plant measured twice a day: that is a minute-level experiment
    globalThis.fetch = mk(Array.from({ length: 6 }, (_, i) => [
      { date: "2025-10-22T08:00:00.000+0200", target: `p${i}`, variable: "var-1", value: 1 },
      { date: "2025-10-22T16:00:00.000+0200", target: `p${i}`, variable: "var-1", value: 2 },
    ]).flat());
    body = await (await realFetch(`${base}/api/experiment-overview?experiment=e&variable=var-1`)).json();
    assert.deepEqual(body.columns.map((c: any) => c.key), ["2025-10-22T08:00", "2025-10-22T16:00"]);
  });
});

// ---------- variables: create, rename, delete (probed on phis-test 2026-10-07) ----------
function variableStub(log: { puts: any[]; posts: { url: string; body: any }[]; deletes: string[] }, values: { n: number }) {
  return (async (url: string, init?: RequestInit) => {
    const path = url.replace(/^.*\/rest/, "");
    const method = init?.method ?? "GET";
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
    if (method === "POST" && path.startsWith("/core/data/count")) { log.posts.push({ url: path, body: JSON.parse(String(init?.body)) }); return jsonResponse(200, { result: values.n }); }
    if (method === "POST") { log.posts.push({ url: path, body: JSON.parse(String(init?.body)) }); return jsonResponse(201, { result: "https://phis.pheno.no/id/variable/zz_made" }); }
    if (method === "PUT") { log.puts.push(JSON.parse(String(init?.body))); return jsonResponse(200, { result: "ok" }); }
    if (method === "DELETE") { log.deletes.push(path); return jsonResponse(200, { result: "ok" }); }
    if (path.startsWith("/core/variables?")) return jsonResponse(200, { result: [{ uri: "var-1", name: "Plant Height" }] });
    if (path.startsWith("/core/variables_group?")) return jsonResponse(200, { result: [] });
    if (path === "/core/variables/var-1") return jsonResponse(200, { result: {
      uri: "var-1", name: "Plant Height", description: "d", datatype: "http://www.w3.org/2001/XMLSchema#decimal", alternative_name: null,
      entity: { uri: "ent-1", name: "Plant" }, characteristic: { uri: "ch-1", name: "Height" }, method: { uri: "m-1", name: "Scan" },
      unit: { uri: "u-1", name: "Millimeter", symbol: "mm" }, entity_of_interest: null, trait: null, species: [], exact_match: [], close_match: [], broad_match: [], narrow_match: [],
      publisher: { uri: "acc" }, publication_date: "2026-01-01",
    } });
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;
}

test("create variable: four parts required, datatype added, a taken name refused; rename sends the whole record with parts as uris (unit and parts never change)", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as { url: string; body: any }[], deletes: [] as string[] };
    globalThis.fetch = variableStub(log, { n: 0 });
    const json = { "Content-Type": "application/json" };
    const create = (body: unknown) => realFetch(`${base}/api/create`, { method: "POST", headers: json, body: JSON.stringify(body) });
    const parts = { entity: "ent-1", characteristic: "ch-1", method: "m-1", unit: "u-1" };
    const missing = await create({ type: "variable", name: "ZZ var", links: [], fields: { entity: "ent-1" } });
    assert.equal(missing.status, 400);
    assert.match((await missing.json()).error, /Characteristic is required/);
    const ok = await create({ type: "variable", name: "ZZ var", links: [], fields: { ...parts, description: "mine" } });
    assert.equal(ok.status, 201, await ok.clone().text());
    assert.deepEqual(log.posts[0], { url: "/core/variables", body: { name: "ZZ var", ...parts, description: "mine", datatype: "http://www.w3.org/2001/XMLSchema#decimal" } });
    const dup = await create({ type: "variable", name: "plant height", links: [], fields: parts });
    assert.equal(dup.status, 400);
    assert.match((await dup.json()).error, /There is already a variable named "Plant Height"/);

    const put = (body: unknown) => realFetch(`${base}/api/node`, { method: "PUT", headers: json, body: JSON.stringify(body) });
    assert.equal((await put({ type: "variable", id: "var-1", name: "Plant Height Max" })).status, 200);
    assert.deepEqual(log.puts[0], { uri: "var-1", name: "Plant Height Max", description: "d", entity: "ent-1", characteristic: "ch-1", method: "m-1", unit: "u-1", datatype: "http://www.w3.org/2001/XMLSchema#decimal", species: [], exact_match: [], close_match: [], broad_match: [], narrow_match: [] });
    assert.equal((await put({ type: "variable", id: "var-1", link: { field: "unit", uris: ["u-2"] } })).status, 400, "no way to change the unit through the API");
  });
});

test("delete variable: refused while it has measured values (counted over all experiments), allowed without", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as { url: string; body: any }[], deletes: [] as string[] };
    const values = { n: 18564 };
    globalThis.fetch = variableStub(log, values);
    const detail = await (await realFetch(`${base}/api/node-detail?type=variable&id=var-1`)).json();
    assert.match(detail.deleteBlocked, /^has 18,564 measured values\. .*research data/);
    assert.deepEqual(detail.actions, ["rename", "delete", "link"]);
    assert.equal(detail.deleteRemovesLinks, true, "its parts can't be unlinked, so Delete must not route through unlink mode");
    const refused = await realFetch(`${base}/api/node?type=variable&id=var-1`, { method: "DELETE" });
    assert.equal(refused.status, 409);
    assert.deepEqual(log.deletes, []);
    assert.ok(log.posts.some((p) => p.url.includes("variables=var-1")), "counted by variable");
    values.n = 0;
    assert.equal((await realFetch(`${base}/api/node?type=variable&id=var-1`, { method: "DELETE" })).status, 200);
    assert.deepEqual(log.deletes, ["/core/variables/var-1"]);
  });
});

test("provenance page: description, period and publisher; rename sends the record back; delete is blocked while it has values", async () => {
  await withServer(async (base) => {
    const writes: string[] = [];
    const puts: any[] = [];
    const counted: string[] = [];
    let values = 18564;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (url.includes("/core/data/count")) { counted.push(url.replace(/^.*\/rest/, "")); return jsonResponse(200, { result: values }); }
      if (method === "DELETE") { writes.push(`DELETE ${url.replace(/^.*\/rest/, "")}`); if (url.includes("/core/data?")) values = 0; return jsonResponse(200, { result: "ok" }); }
      if (method === "PUT") { puts.push(JSON.parse(String(init?.body))); return jsonResponse(200, { result: "ok" }); }
      if (url.includes("/core/provenances/prov-1")) return jsonResponse(200, { result: {
        uri: "prov-1", name: "PBar1x4 import", description: "Imported from a TraitFinder export",
        prov_activity: [{ rdf_type: "http://www.w3.org/ns/prov#Activity", uri: null, start_date: "2025-10-22T10:54:51Z", end_date: "2026-01-02T12:36:19Z", settings: null }],
        prov_agent: null, publisher: { uri: "acc", email: "admin@opensilex.org" },
      } });
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;
    const json = { "Content-Type": "application/json" };
    const d = await (await realFetch(`${base}/api/node-detail?type=provenance&id=prov-1`)).json();
    assert.deepEqual(d.facts, [{ label: "Description", value: "Imported from a TraitFinder export" }, { label: "Period", value: "2025-10-22 to 2026-01-02" }, { label: "Published by", value: "admin@opensilex.org" }]);
    assert.deepEqual(d.actions, ["rename", "delete", "link"]);
    assert.equal(d.deleteBlocked, "has 18,564 measured values. Delete them first.");
    assert.equal(d.deleteFix, undefined, "no delete of every value of a provenance");
    assert.ok(counted[0].includes("provenances=prov-1"), "counted by provenance");

    assert.equal((await realFetch(`${base}/api/node`, { method: "PUT", headers: json, body: JSON.stringify({ type: "provenance", id: "prov-1", name: "PBar1x4 – TraitFinder import" }) })).status, 200);
    assert.deepEqual(puts[0], { uri: "prov-1", name: "PBar1x4 – TraitFinder import", description: "Imported from a TraitFinder export", prov_activity: [{ rdf_type: "http://www.w3.org/ns/prov#Activity", uri: null, start_date: "2025-10-22T10:54:51Z", end_date: "2026-01-02T12:36:19Z", settings: null }] });

    assert.equal((await realFetch(`${base}/api/node?type=provenance&id=prov-1`, { method: "DELETE" })).status, 409);
    assert.deepEqual(writes, []);
    values = 0;
    assert.equal((await realFetch(`${base}/api/node?type=provenance&id=prov-1`, { method: "DELETE" })).status, 200);
    assert.deepEqual(writes, ["DELETE /core/provenances/prov-1"]);
  });
});

test("provenance values: listed per experiment and import; deleting one leaves the others and removes that import's stored file", async () => {
  await withServer(async (base) => {
    const writes: string[] = [];
    // The values PHIS holds: how many, in which experiment, from which import.
    let data = [{ experiment: "e-1", batch: "b-1", n: 10 }, { experiment: "e-2", batch: "b-2", n: 5 }];
    let histories = [{ uri: "b-1", issued: "2026-12-01T10:00:00Z", documentUri: "doc-1" }, { uri: "b-2", issued: "2026-12-02T10:00:00Z", documentUri: "doc-2" }];
    let historyDeleteFails = false;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = url.replace(/^.*\/rest/, "");
      const q = new URL(url).searchParams;
      const matching = (experiment: string | null) => data.filter((d) => (!experiment || d.experiment === experiment) && (!q.get("batch_uri") || d.batch === q.get("batch_uri")));
      if (path.startsWith("/core/data/count")) return jsonResponse(200, { result: matching(q.get("experiments")).reduce((n, d) => n + d.n, 0) });
      if (path.startsWith("/core/data/search")) return jsonResponse(200, { result: matching(null).slice(0, 1).map((d) => ({ provenance: { uri: "prov-1", experiments: [d.experiment] } })) });
      if (method === "DELETE") {
        writes.push(`DELETE ${path}`);
        if (path.startsWith("/core/data?")) {
          const gone = matching(q.get("experiment"));
          data = data.filter((d) => !gone.includes(d));
          // As phis-test did (2026-12-04): a delete by batch_uri that empties the batch also drops its history, not its stored file.
          const b = q.get("batch_uri");
          if (b && !data.some((d) => d.batch === b)) histories = histories.filter((h) => h.uri !== b);
        }
        if (historyDeleteFails && path.startsWith("/core/data/batch_history/")) return jsonResponse(500, { result: { message: "boom" } });
        return jsonResponse(200, { result: "ok" });
      }
      if (path.startsWith("/core/experiments?")) return jsonResponse(200, { result: ["1", "2", "3"].map((i) => ({ uri: `e-${i}`, name: `Trial ${i}` })) });
      if (path.startsWith("/core/data/batch_history?")) return jsonResponse(200, { result: histories });
      if (path.startsWith("/core/data/batch_history/")) {
        const h = histories.find((x) => path.endsWith(x.uri));
        return h ? jsonResponse(200, { result: h }) : jsonResponse(404, { result: { message: "Invalid or unknown batch URI" } });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;
    const del = (query: string) => realFetch(`${base}/api/provenance-values?${query}`, { method: "DELETE" });
    const list = await (await realFetch(`${base}/api/provenance-values?id=prov-1`)).json();
    assert.equal(list.total, 15);
    assert.deepEqual(list.experiments.map((e: any) => [e.experiment, e.count, e.imports.map((i: any) => i.batch)]), [["e-1", 10, ["b-1"]], ["e-2", 5, ["b-2"]]]);
    assert.deepEqual(list.experiments[0], { experiment: "e-1", name: "Trial 1", count: 10, imports: [{ batch: "b-1", issued: "2026-12-01T10:00:00Z", count: 10 }] });
    // Nothing that could widen a delete is accepted: no experiment, or a batch that is named but empty.
    for (const query of ["id=prov-1&expected=15", "experiment=e-1&expected=10", "id=prov-1&experiment=&expected=10", "id=prov-1&experiment=e-1&batch=&expected=10",
      "id=prov-1&experiment=e-1", "id=prov-1&experiment=e-1&expected=", "id=prov-1&experiment=e-1&expected=-1", "id=prov-1&experiment=e-1&expected=1.5", "id=prov-1&experiment=e-1&expected=all"]) assert.equal((await del(query)).status, 400, query);
    // More (or fewer) values than the confirm named: nothing is deleted.
    for (const query of ["id=prov-1&experiment=e-1&expected=9", "id=prov-1&experiment=e-1&batch=b-1&expected=11"]) {
      const changed = await del(query);
      assert.equal(changed.status, 409, query);
      assert.match((await changed.json()).error, /The values changed .* Nothing was deleted/);
    }
    // Nothing there: no delete is sent to PHIS at all.
    for (const query of ["id=prov-1&experiment=e-3&expected=0", "id=prov-1&experiment=e-3&expected=10", "id=prov-1&experiment=e-1&batch=b-2&expected=5"]) {
      const none = await del(query);
      assert.equal(none.status, 200, query);
      assert.deepEqual(await none.json(), { deleted: 0 });
    }
    assert.deepEqual(writes, []);
    const one = await del("id=prov-1&experiment=e-1&batch=b-1&expected=10");
    assert.equal(one.status, 200);
    assert.deepEqual(await one.json(), { deleted: 10 });
    // PHIS already dropped the history with the values: the stored file still goes, and no history delete is sent.
    assert.deepEqual(writes, ["DELETE /core/data?experiment=e-1&provenance=prov-1&batch_uri=b-1", "DELETE /core/documents/doc-1"]);
    writes.length = 0;
    historyDeleteFails = true;
    const whole = await del("id=prov-1&experiment=e-2&expected=5");
    assert.equal(whole.status, 200, "a failed clean-up doesn't fail the delete");
    assert.deepEqual(await whole.json(), { deleted: 5 });
    assert.deepEqual(writes, ["DELETE /core/data?experiment=e-2&provenance=prov-1", "DELETE /core/documents/doc-2", "DELETE /core/data/batch_history/b-2"]);
    assert.ok(writes.every((w) => !w.includes("e-1")));
    // A batch that still has values elsewhere keeps its file and history.
    writes.length = 0;
    data = [{ experiment: "e-1", batch: "b-1", n: 3 }, { experiment: "e-2", batch: "b-1", n: 4 }];
    assert.equal((await del("id=prov-1&experiment=e-1&batch=b-1&expected=3")).status, 200);
    assert.deepEqual(writes, ["DELETE /core/data?experiment=e-1&provenance=prov-1&batch_uri=b-1"]);
    // A history that can't be read before the delete (it names the stored file) is logged.
    data = [{ experiment: "e-1", batch: "b-gone", n: 2 }];
    const logged: string[] = [], log = console.error;
    console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
    try {
      assert.equal((await del("id=prov-1&experiment=e-1&batch=b-gone&expected=2")).status, 200);
    } finally { console.error = log; }
    assert.ok(logged.some((l) => /b-gone.*Invalid or unknown batch URI/.test(l)), logged.join(" | "));
  });
});

test("past imports: newest first, only those whose values this account can see, each with what is needed to undo it", async () => {
  await withServer(async (base) => {
    // PHIS hands them over in no reliable order.
    const histories = [{ uri: "b-1", issued: "2026-12-01T10:00:00Z" }, { uri: "b-gone", issued: "2026-11-01T10:00:00Z" }, { uri: "b-3", issued: "2026-12-03T10:00:00Z" }, { uri: "b-2", issued: "2026-12-02T10:00:00Z" }];
    // b-3 wrote to e-9, an experiment this account cannot see: PHIS answers its data search with nothing.
    const data = [{ experiment: "e-1", batch: "b-1", n: 10 }, { experiment: "e-2", batch: "b-2", n: 5 }];
    const asked: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = url.replace(/^.*\/rest/, "");
      const q = new URL(url).searchParams;
      asked.push(method + " " + path);
      if (method !== "GET" && !path.startsWith("/core/data/search") && !path.startsWith("/core/data/count")) throw new Error(`a write: ${method} ${url}`);
      const rows = data.filter((d) => d.batch === q.get("batch_uri"));
      if (path.startsWith("/core/data/search")) return jsonResponse(200, { result: rows.slice(0, 1).map((d) => ({ provenance: { uri: "prov-1", experiments: [d.experiment] } })) });
      if (path.startsWith("/core/data/count")) return jsonResponse(200, { result: data.filter((d) => d.batch === q.get("batch_uri") && d.experiment === q.get("experiments")).reduce((n, d) => n + d.n, 0) });
      if (path.startsWith("/core/data/batch_history?")) return jsonResponse(200, { result: histories });
      if (path.startsWith("/core/provenances?")) return jsonResponse(200, { result: [{ uri: "prov-1", name: "PlantEye_Parameters" }] });
      if (path.startsWith("/core/experiments?")) return jsonResponse(200, { result: ["1", "2"].map((i) => ({ uri: `e-${i}`, name: `Trial ${i}` })) });
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;
    const list = await (await realFetch(`${base}/api/imports`)).json();
    assert.deepEqual(list.map((i: any) => [i.batch, i.experiment.name, i.count]), [["b-2", "Trial 2", 5], ["b-1", "Trial 1", 10]], "newest first; the import this account cannot see is not there");
    assert.deepEqual(list[0], { batch: "b-2", issued: "2026-12-02T10:00:00Z", count: 5, provenance: { uri: "prov-1", id: "prov-1", name: "PlantEye_Parameters" }, experiment: { uri: "e-2", id: "e-2", name: "Trial 2" } });
    assert.ok(asked.every((a) => !a.startsWith("DELETE") && !a.startsWith("PUT")), "reading the list writes nothing");
    assert.equal((await realFetch(`${base}/api/imports`, { method: "DELETE" })).status, 404, "only a read is offered; an undo goes through provenance-values");
    // The list is kept a minute per account (about 45 PHIS calls to build); a fresh one is one ask away, for after the page's own writes.
    const calls = asked.length;
    assert.deepEqual(await (await realFetch(`${base}/api/imports`)).json(), list);
    assert.equal(asked.length, calls, "a second look within the minute asks PHIS nothing");
    await (await realFetch(`${base}/api/imports?fresh=1`)).json();
    assert.ok(asked.length > calls, "?fresh=1 asks PHIS again");
  });
});

// ---------- people in an experiment or project, in a role the user picks ----------
function roleStub(log: { puts: any[] }, dtos: Record<string, any>) {
  return (async (url: string, init?: RequestInit) => {
    const path = url.replace(/^.*\/rest/, "");
    const method = init?.method ?? "GET";
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
    if (method === "PUT") { log.puts.push({ path, body: JSON.parse(String(init?.body)) }); return jsonResponse(200, { result: "ok" }); }
    if (path.startsWith("/security/persons/")) return jsonResponse(200, { result: { uri: decodeURIComponent(path.split("/").pop()!), first_name: "Ann", last_name: "Lee" } });
    const m = path.match(/^\/core\/(experiments|projects)\/(.+)$/);
    if (m && dtos[m[2]]) return jsonResponse(200, { result: dtos[m[2]] });
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;
}

test("link a person to an experiment or project: needs a role (never defaulted), writes only that field, counts one already there; people never go through the generic pairs", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[] };
    globalThis.fetch = roleStub(log, {
      "exp-1": { uri: "exp-1", name: "Trial", objective: "o", start_date: "2026-01-01", scientific_supervisors: ["per-1"], technical_supervisors: [], organisations: [], facilities: [], projects: [], factors: [], groups: [] },
      "prj-1": { uri: "prj-1", name: "Proj", start_date: "2026-01-01", coordinators: [], scientific_contacts: [], administrative_contacts: [], related_projects: [] },
    });
    const link = (body: unknown) => realFetch(`${base}/api/link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const items = [{ type: "experiment", id: "exp-1" }, { type: "person", id: "per-2" }];

    const none = await link({ items });
    assert.equal(none.status, 400);
    assert.match((await none.json()).error, /Say which role: scientific supervisor or technical supervisor/);
    assert.equal((await link({ items, role: "coordinators" })).status, 400, "a role of another type is refused");
    assert.equal(log.puts.length, 0, "nothing written without a valid role");

    const ok = await link({ items, role: "technical_supervisors" });
    assert.deepEqual(await ok.json(), { ok: true, linkedPairs: 1, alreadyLinked: 0 });
    assert.deepEqual(log.puts[0].body.technical_supervisors, ["per-2"]);
    assert.deepEqual(log.puts[0].body.scientific_supervisors, ["per-1"], "the other role is left as it was");

    log.puts.length = 0;
    const again = await link({ items: [{ type: "experiment", id: "exp-1" }, { type: "person", id: "per-1" }], role: "scientific_supervisors" });
    assert.deepEqual(await again.json(), { ok: true, linkedPairs: 0, alreadyLinked: 1 });

    const proj = await link({ items: [{ type: "project", id: "prj-1" }, { type: "person", id: "per-2" }], role: "scientific_contacts" });
    assert.equal(proj.status, 200);
    assert.deepEqual(log.puts.at(-1).body.scientific_contacts, ["per-2"]);

    log.puts.length = 0;
    const mixed = await link({ items: [...items, { type: "project", id: "prj-1" }], role: "technical_supervisors" });
    assert.equal(mixed.status, 400, "a person is linked on its own, not within a bigger mix");
    const alone = await link({ items: [{ type: "person", id: "per-1" }, { type: "person", id: "per-2" }] });
    assert.equal(alone.status, 400);
    assert.equal(log.puts.length, 0);
  });
});

test("unlink selection of an experiment and a person removes the person from every role that holds them, named in plain words", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[] };
    globalThis.fetch = roleStub(log, {
      "exp-1": { uri: "exp-1", name: "Trial", objective: "o", start_date: "2026-01-01", scientific_supervisors: ["per-1"], technical_supervisors: ["per-1", "per-2"], organisations: [], facilities: [], projects: [], factors: [], groups: [] },
    });
    const unlink = (body: unknown) => realFetch(`${base}/api/unlink`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const items = [{ type: "experiment", id: "exp-1" }, { type: "person", id: "per-1" }];
    const preview = await (await unlink({ items })).json();
    assert.deepEqual(preview.links, ["Trial — scientific supervisors: Ann Lee", "Trial — technical supervisors: Ann Lee"]);
    assert.equal(log.puts.length, 0, "the preview writes nothing");
    const done = await unlink({ items, confirm: true });
    assert.equal(done.status, 200);
    assert.equal(log.puts.length, 2);
    assert.deepEqual(log.puts[0].body.scientific_supervisors, []);
    assert.deepEqual(log.puts[1].body.technical_supervisors, ["per-2"], "only this person goes; the other supervisor stays");
  });
});

// ---------- persons: create (alone or for an account), rename, give an account ----------
function personStub(log: { posts: { url: string; body: any }[]; puts: any[] }) {
  const persons: Record<string, any> = {
    "per-1": { uri: "per-1", first_name: "Ann", last_name: "Lee", email: "ann@uit.no", affiliation: "UiT", phone_number: null, orcid: null, account: null },
    "per-2": { uri: "per-2", first_name: "Bo", last_name: "Ek", email: "bo@uit.no", affiliation: null, phone_number: null, orcid: null, account: "acc-9" },
  };
  const accounts: Record<string, any> = {
    "acc-1": { uri: "acc-1", email: "thomas@nmbu.no", linked_person: null },
    "acc-2": { uri: "acc-2", email: "taken@uit.no", linked_person: "per-2" },
    "acc-9": { uri: "acc-9", email: "bo@uit.no", linked_person: "per-2" },
  };
  return (async (url: string, init?: RequestInit) => {
    const path = url.replace(/^.*\/rest/, "");
    const method = init?.method ?? "GET";
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
    if (method === "POST") { log.posts.push({ url: path, body: JSON.parse(String(init?.body)) }); return jsonResponse(201, { result: "https://phis.pheno.no/id/user/person.made" }); }
    if (method === "PUT") { log.puts.push(JSON.parse(String(init?.body))); return jsonResponse(200, { result: "ok" }); }
    let m: RegExpMatchArray | null;
    if ((m = path.match(/^\/security\/persons\/(.+)$/))) return jsonResponse(200, { result: persons[decodeURIComponent(m[1])] });
    if ((m = path.match(/^\/security\/accounts\/(.+)$/))) return jsonResponse(200, { result: accounts[decodeURIComponent(m[1])] });
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;
}

test("create person: first name + last name + email; for an account it takes the account's email and refuses an account that has a person; from an experiment it is refused (a role is needed first)", async () => {
  await withServer(async (base) => {
    const log = { posts: [] as { url: string; body: any }[], puts: [] as any[] };
    globalThis.fetch = personStub(log);
    const create = (body: unknown) => realFetch(`${base}/api/create`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const alone = await create({ type: "person", name: "Ann", links: [], fields: { last_name: "Lee", email: "ann@uit.no", affiliation: "UiT" } });
    assert.equal(alone.status, 201, await alone.clone().text());
    assert.equal((await alone.json()).label, "Ann Lee");
    assert.deepEqual(log.posts[0], { url: "/security/persons", body: { first_name: "Ann", last_name: "Lee", email: "ann@uit.no", affiliation: "UiT" } });

    assert.equal((await create({ type: "person", name: "Ann", links: [], fields: { last_name: "Lee" } })).status, 400, "an email is needed when there is no account");
    assert.equal((await create({ type: "person", name: "Ann", links: [], fields: {} })).status, 400, "a last name is needed");

    const forAcc = await create({ type: "person", name: "Thomas", links: [{ type: "account", id: "acc-1" }], fields: { last_name: "Bawin" } });
    assert.equal(forAcc.status, 201, await forAcc.clone().text());
    assert.deepEqual(log.posts[1].body, { first_name: "Thomas", last_name: "Bawin", email: "thomas@nmbu.no", account: "acc-1" }, "the account's email, and the account itself, go along");

    const taken = await create({ type: "person", name: "X", links: [{ type: "account", id: "acc-2" }], fields: { last_name: "Y" } });
    assert.equal(taken.status, 400);
    assert.match((await taken.json()).error, /taken@uit.no already has a person/);

    const n = log.posts.length;
    const fromExp = await create({ type: "person", name: "Ann", links: [{ type: "experiment", id: "exp-1" }], fields: { last_name: "Lee", email: "a@b.no" } });
    assert.equal(fromExp.status, 400);
    assert.match((await fromExp.json()).error, /Make the person first/);
    assert.equal(log.posts.length, n, "nothing written");
  });
});

test("rename person: 'First Last' goes back as first and last name, the rest of the record kept; one word is refused", async () => {
  await withServer(async (base) => {
    const log = { posts: [] as { url: string; body: any }[], puts: [] as any[] };
    globalThis.fetch = personStub(log);
    const put = (name: string) => realFetch(`${base}/api/node`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "person", id: "per-1", name }) });
    assert.equal((await put("Mary Ann van Dijk")).status, 200);
    assert.deepEqual(log.puts[0], { uri: "per-1", first_name: "Mary Ann van", last_name: "Dijk", email: "ann@uit.no", affiliation: "UiT" });
    log.puts.length = 0;
    const one = await put("Madonna");
    assert.equal(one.status, 400);
    assert.match((await one.json()).error, /first and a last name/);
    assert.equal(log.puts.length, 0);
    const del = await realFetch(`${base}/api/node?type=person&id=per-1`, { method: "DELETE" });
    assert.notEqual(del.status, 200, "PHIS has no person delete");
  });
});

test("link person + account: the person gets the account (set once); one of each; a person or account already linked is refused", async () => {
  await withServer(async (base) => {
    const log = { posts: [] as { url: string; body: any }[], puts: [] as any[] };
    globalThis.fetch = personStub(log);
    const link = (items: any[]) => realFetch(`${base}/api/link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items }) });
    const ok = await link([{ type: "person", id: "per-1" }, { type: "account", id: "acc-1" }]);
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.deepEqual(log.puts[0], { uri: "per-1", first_name: "Ann", last_name: "Lee", email: "ann@uit.no", affiliation: "UiT", account: "acc-1" });

    log.puts.length = 0;
    const hasAcc = await link([{ type: "person", id: "per-2" }, { type: "account", id: "acc-1" }]);
    assert.equal(hasAcc.status, 400);
    assert.match((await hasAcc.json()).error, /already has an account/);
    const accTaken = await link([{ type: "person", id: "per-1" }, { type: "account", id: "acc-2" }]);
    assert.equal(accTaken.status, 400);
    assert.match((await accTaken.json()).error, /taken@uit.no already has a person/);
    const two = await link([{ type: "person", id: "per-1" }, { type: "person", id: "per-2" }, { type: "account", id: "acc-1" }]);
    assert.equal(two.status, 400);
    assert.equal(log.puts.length, 0, "nothing written when refused");
    const unlink = await (await realFetch(`${base}/api/unlink`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: [{ type: "person", id: "per-2" }, { type: "account", id: "acc-9" }] }) })).json();
    assert.deepEqual(unlink.links, [], "a person's account is not something Unlink selection lists or removes");
  });
});

test("a device's person in charge: set from a selection (replacing another, counting one already there), listed and cleared by Unlink selection; one person only", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    const devices: Record<string, any> = {
      "dev-1": { uri: "dev-1", name: "Cam A", rdf_type: "vocabulary:RGBCamera", brand: "Nikon", person_in_charge: null },
      "dev-2": { uri: "dev-2", name: "Cam B", rdf_type: "vocabulary:RGBCamera", person_in_charge: "per-1" },
    };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const path = url.replace(/^.*\/rest/, "");
      const method = init?.method ?? "GET";
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (method === "PUT") { puts.push(JSON.parse(String(init?.body))); return jsonResponse(200, { result: "ok" }); }
      let m: RegExpMatchArray | null;
      if ((m = path.match(/^\/core\/devices\/(.+)$/))) return jsonResponse(200, { result: devices[decodeURIComponent(m[1])] });
      if ((m = path.match(/^\/security\/persons\/(.+)$/))) return jsonResponse(200, { result: { uri: decodeURIComponent(m[1]), first_name: "Ann", last_name: "Lee" } });
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;
    const post = (path: string, body: unknown) => realFetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const dev = (id: string) => ({ type: "device", id });

    const set = await post("/api/link", { items: [dev("dev-1"), dev("dev-2"), { type: "person", id: "per-2" }] });
    assert.deepEqual(await set.json(), { ok: true, linkedPairs: 2, alreadyLinked: 0 });
    assert.deepEqual(puts.map((b) => [b.uri, b.person_in_charge]), [["dev-1", "per-2"], ["dev-2", "per-2"]], "the other person is replaced");
    assert.equal(puts[0].brand, "Nikon", "the rest of the record goes back");

    puts.length = 0;
    const same = await post("/api/link", { items: [dev("dev-2"), { type: "person", id: "per-1" }] });
    assert.deepEqual(await same.json(), { ok: true, linkedPairs: 0, alreadyLinked: 1 });
    assert.equal(puts.length, 0);

    const two = await post("/api/link", { items: [dev("dev-1"), { type: "person", id: "per-1" }, { type: "person", id: "per-2" }] });
    assert.equal(two.status, 400);
    assert.match((await two.json()).error, /one person in charge/);

    const preview = await (await post("/api/unlink", { items: [dev("dev-2"), { type: "person", id: "per-1" }] })).json();
    assert.deepEqual(preview.links, ["Cam B — person in charge: Ann Lee"]);
    assert.equal(puts.length, 0, "the preview writes nothing");
    assert.equal((await post("/api/unlink", { items: [dev("dev-2"), { type: "person", id: "per-1" }], confirm: true })).status, 200);
    assert.equal(puts.length, 1);
    assert.equal("person_in_charge" in puts[0], false, "cleared by leaving it out");
    const none = await (await post("/api/unlink", { items: [dev("dev-1"), { type: "person", id: "per-1" }] })).json();
    assert.deepEqual(none.links, [], "a person who isn't in charge of that device is not listed");
  });
});

// ---------- groups: members with a profile, sharing, create/rename/delete (probed on phis-test 2026-10-07) ----------
function groupStub(log: { puts: any[]; posts: { url: string; body: any }[]; deletes: string[] }) {
  void import("../src/node-types.ts").then((m) => m._resetSharedCacheForTests());
  const groups: Record<string, any> = {
    "grp-1": { uri: "grp-1", name: "Researchers", description: "Authenticated users", user_profiles: [{ user_uri: "acc-1", profile_uri: "prof-r", user_name: "a@uit.no", profile_name: "Researcher profile" }] },
  };
  const accounts: Record<string, any> = { "acc-1": { uri: "acc-1", email: "a@uit.no" }, "acc-2": { uri: "acc-2", email: "b@uit.no" }, "acc-3": { uri: "acc-3", email: "c@uit.no" } };
  return (async (url: string, init?: RequestInit) => {
    const path = decodeURIComponent(url.replace(/^.*\/rest/, ""));
    const method = init?.method ?? "GET";
    const list = (rows: unknown[]) => jsonResponse(200, { result: rows });
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
    if (method === "POST") { log.posts.push({ url: path, body: JSON.parse(String(init?.body)) }); return jsonResponse(201, { result: "https://phis.pheno.no/id/group/zz_made" }); }
    if (method === "PUT") { log.puts.push({ url: path, body: JSON.parse(String(init?.body)) }); return jsonResponse(200, { result: "ok" }); }
    if (method === "DELETE") { log.deletes.push(path); return jsonResponse(200, { result: "ok" }); }
    let m: RegExpMatchArray | null;
    if (path.startsWith("/security/groups?")) return list(Object.values(groups));
    if ((m = path.match(/^\/security\/groups\/(.+)$/))) return jsonResponse(200, { result: groups[m[1]] });
    if ((m = path.match(/^\/security\/accounts\/(.+)$/))) return jsonResponse(200, { result: accounts[m[1]] });
    if (path.startsWith("/security/accounts?")) return list(Object.values(accounts));
    if ((m = path.match(/^\/security\/profiles\/(.+)$/))) return m[1] === "prof-x" ? jsonResponse(404, { result: { message: "unknown" } }) : jsonResponse(200, { result: { uri: m[1], name: "P" } });
    if (path.startsWith("/core/experiments?")) return list([{ uri: "exp-1", name: "Trial" }]);
    if (path === "/core/experiments/exp-1") return jsonResponse(200, { result: { uri: "exp-1", name: "Trial", objective: "o", start_date: "2026-01-01", groups: ["grp-1"], scientific_supervisors: [], technical_supervisors: [], organisations: [], facilities: [], projects: [], factors: [] } });
    if (path.startsWith("/core/germplasm?")) return list([]);
    if (path.startsWith("/core/organisations?") || path.startsWith("/core/sites?")) return list([]);
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;
}

test("group: the page lists members and what is shared; rename sends the members back (an update replaces them all); the delete confirm says who loses access", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as any[], deletes: [] as string[] };
    globalThis.fetch = groupStub(log);
    const d = await (await realFetch(`${base}/api/node-detail?type=group&id=grp-1`)).json();
    assert.deepEqual(d.actions, ["rename", "delete", "link"]);
    assert.equal(d.deleteRemovesLinks, true);
    assert.equal(d.deleteWarning, "Its 1 member loses the access it gives and 1 experiment stops being shared.");
    assert.deepEqual(d.relations.find((r: any) => r.label === "Shared experiments").items.map((i: any) => i.label), ["Trial"]);
    assert.equal(d.relations.find((r: any) => r.label === "Members").field, "member", "members have an × (unlink) like other links");

    const put = (name: string) => realFetch(`${base}/api/node`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "group", id: "grp-1", name }) });
    assert.equal((await put("Scientists")).status, 200);
    assert.deepEqual(log.puts[0].body, { uri: "grp-1", name: "Scientists", description: "Authenticated users", user_profiles: [{ user_uri: "acc-1", profile_uri: "prof-r" }] }, "the member list goes back — leaving it out would remove everyone");
  });
});

test("add accounts to a group with a profile: the profile is required and checked, existing pairs are kept and counted, the whole list goes back; a mix with other things is refused", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as any[], deletes: [] as string[] };
    globalThis.fetch = groupStub(log);
    const link = (body: unknown) => realFetch(`${base}/api/link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const items = [{ type: "group", id: "grp-1" }, { type: "account", id: "acc-1" }, { type: "account", id: "acc-2" }];

    const none = await link({ items });
    assert.equal(none.status, 400);
    assert.match((await none.json()).error, /which profile/);
    assert.equal((await link({ items, profile: "prof-x" })).status, 404, "a profile that doesn't exist is refused");
    assert.equal(log.puts.length, 0, "nothing written yet");

    const ok = await link({ items, profile: "prof-r" });
    assert.deepEqual(await ok.json(), { ok: true, linkedPairs: 1, alreadyLinked: 1 }, "acc-1 already had this profile; acc-2 is new");
    assert.deepEqual(log.puts[0].body.user_profiles, [{ user_uri: "acc-1", profile_uri: "prof-r" }, { user_uri: "acc-2", profile_uri: "prof-r" }]);
    assert.equal(log.puts[0].body.name, "Researchers");

    log.puts.length = 0;
    const second = await link({ items: [items[0], items[1]], profile: "prof-d" });
    assert.deepEqual(await second.json(), { ok: true, linkedPairs: 1, alreadyLinked: 0 }, "the same person with another profile is a second pair, as PHIS allows");
    assert.equal(log.puts[0].body.user_profiles.length, 2);

    log.puts.length = 0;
    const mixed = await link({ items: [...items, { type: "experiment", id: "exp-1" }], profile: "prof-r" });
    assert.equal(mixed.status, 400);
    assert.match((await mixed.json()).error, /on their own/);
    assert.equal(log.puts.length, 0);
  });
});

test("unlink a group and an account lists every profile the account has there and removes the account; share and unshare an experiment through its `groups`", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as any[], deletes: [] as string[] };
    globalThis.fetch = groupStub(log);
    const post = (path: string, body: unknown) => realFetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const items = [{ type: "group", id: "grp-1" }, { type: "account", id: "acc-1" }];
    const preview = await (await post("/api/unlink", { items })).json();
    assert.deepEqual(preview.links, ["a@uit.no — member of Researchers as Researcher profile"]);
    assert.equal(log.puts.length, 0);
    assert.equal((await post("/api/unlink", { items, confirm: true })).status, 200);
    assert.deepEqual(log.puts[0].body.user_profiles, [], "the account's pairs are gone, the group stays");
    assert.deepEqual((await (await post("/api/unlink", { items: [items[0], { type: "account", id: "acc-3" }] })).json()).links, [], "an account that isn't a member is not listed");

    log.puts.length = 0;
    const share = await post("/api/link", { items: [{ type: "experiment", id: "exp-1" }, { type: "group", id: "grp-2" }] });
    assert.equal(share.status, 200, await share.clone().text());
    const put = log.puts.find((p) => p.url === "/core/experiments")!;
    assert.deepEqual(put.body.groups, ["grp-1", "grp-2"], "added to the groups it already has");
  });
});

test("create group: name + description, created without members; from a selected experiment it is shared with it", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as { url: string; body: any }[], deletes: [] as string[] };
    globalThis.fetch = groupStub(log);
    const create = (body: unknown) => realFetch(`${base}/api/create`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const none = await create({ type: "group", name: "Testers", links: [] });
    assert.equal(none.status, 400);
    assert.match((await none.json()).error, /Description is required/);
    const ok = await create({ type: "group", name: "Testers", links: [], fields: { description: "Beta users" } });
    assert.equal(ok.status, 201, await ok.clone().text());
    assert.deepEqual(log.posts[0], { url: "/security/groups", body: { name: "Testers", description: "Beta users" } });
    const shared = await create({ type: "group", name: "Trial team", links: [{ type: "experiment", id: "exp-1" }], fields: { description: "x" } });
    assert.equal(shared.status, 201, await shared.clone().text());
    assert.ok(log.puts.some((p) => p.url === "/core/experiments"), "the experiment is shared with the new group right after");
  });
});

test("group page reads the shared things ONCE per view (the lists and the delete warning share one scan), so PHIS isn't hit five times over", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as any[], deletes: [] as string[] };
    const inner = groupStub(log);
    let expReads = 0;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (/\/core\/experiments\/exp-1$/.test(url)) expReads++;
      return inner(url, init);
    }) as typeof fetch;
    const d = await (await realFetch(`${base}/api/node-detail?type=group&id=grp-1`)).json();
    assert.ok(d.deleteWarning && d.relations.length >= 2);
    assert.equal(expReads, 1, "one read of the experiment for the whole page");
  });
});

// ---------- profiles: the rights editor's data, create (from another profile), rename (probed on phis-test 2026-10-07) ----------
const CATALOGUE = {
  "0": { group_id: "Accounts", group_key_name: "credential-groups.accounts", credentials: [{ id: "account-modification", name: "credential.default.modification" }, { id: "account-access", name: "credential.default.access" }] },
  "1": { group_id: "Annotations", group_key_name: "credential-groups.annotations", credentials: [{ id: "annotation-modification", name: "credential.default.modification" }, { id: "annotation-delete", name: "credential.default.delete" }] },
  "2": { group_id: "Scientific-objects", group_key_name: "credential-groups.scientific-objects", credentials: [{ id: "so-access", name: "credential.default.access" }] },
};
function profileStub(log: { puts: any[]; posts: { url: string; body: any }[] }) {
  const profiles: Record<string, any> = {
    "prof-r": { uri: "prof-r", name: "Researcher profile", credentials: ["account-access", "annotation-delete", "dataverse-modification"] },
    "prof-d": { uri: "prof-d", name: "Default profile", credentials: [] },
  };
  return (async (url: string, init?: RequestInit) => {
    const path = decodeURIComponent(url.replace(/^.*\/rest/, ""));
    const method = init?.method ?? "GET";
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
    if (method === "POST") { log.posts.push({ url: path, body: JSON.parse(String(init?.body)) }); return jsonResponse(201, { result: "https://phis.pheno.no/id/profile/zz_made" }); }
    if (method === "PUT") { const b = JSON.parse(String(init?.body)); log.puts.push(b); profiles[b.uri].credentials = b.credentials; return jsonResponse(200, { result: "ok" }); }
    let m: RegExpMatchArray | null;
    if (path === "/security/credentials") return jsonResponse(200, { result: CATALOGUE });
    if (path.startsWith("/security/profiles?")) return jsonResponse(200, { result: Object.values(profiles) });
    if ((m = path.match(/^\/security\/profiles\/(.+)$/))) return jsonResponse(200, { result: profiles[m[1]] });
    if (path.startsWith("/security/groups?")) return jsonResponse(200, { result: [{ uri: "grp-1", name: "Researchers", user_profiles: [{ user_uri: "acc-1", profile_uri: "prof-r" }, { user_uri: "acc-2", profile_uri: "prof-r" }, { user_uri: "acc-1", profile_uri: "prof-d" }] }] });
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;
}

test("profile rights: the catalogue shaped as areas x see/change/delete (access-controlling areas flagged), the profile's rights, who holds it; rights PHIS doesn't list are kept as extras", async () => {
  await withServer(async (base) => {
    globalThis.fetch = profileStub({ puts: [], posts: [] });
    const r = await (await realFetch(`${base}/api/profile-rights?profile=prof-r`)).json();
    assert.deepEqual(r.areas.map((a: any) => [a.label, a.controlsAccess ?? false]), [["Accounts", true], ["Annotations", false], ["Scientific objects", false]]);
    assert.deepEqual(r.areas[0].rights, [{ id: "account-modification", kind: "modification", label: "Change" }, { id: "account-access", kind: "access", label: "See" }]);
    assert.deepEqual(r.credentials, ["account-access", "annotation-delete", "dataverse-modification"]);
    assert.deepEqual(r.extra, ["dataverse-modification"], "a right the catalogue lacks isn't lost");
    assert.deepEqual(r.usedBy, [{ id: "grp-1", label: "Researchers", members: 2 }], "2 accounts hold it");
    assert.equal((await realFetch(`${base}/api/profile-rights`)).status, 400);
  });
});

test("profile rights: saving replaces the whole list, only with rights PHIS knows (or the profile already has); a profile with no rights is allowed", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as any[] };
    globalThis.fetch = profileStub(log);
    const put = (body: unknown) => realFetch(`${base}/api/profile-rights`, { method: "PUT", headers: { "Content-Type": "application/json", "X-Graph-Explorer": "1" }, body: JSON.stringify(body) });
    const bad = await put({ profile: "prof-r", credentials: ["account-access", "made-up-right"] });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /Not a right PHIS knows: made-up-right/);
    assert.equal(log.puts.length, 0);

    const ok = await put({ profile: "prof-r", credentials: ["so-access", "so-access", "dataverse-modification"] });
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.deepEqual(log.puts[0], { uri: "prof-r", name: "Researcher profile", credentials: ["so-access", "dataverse-modification"] }, "deduplicated; the right the catalogue lacks stays allowed because the profile had it");
    assert.deepEqual((await ok.json()).credentials, ["dataverse-modification", "so-access"], "the answer is the refreshed state");

    assert.equal((await put({ profile: "prof-d", credentials: [] })).status, 200, "empty is allowed");
  });
});

test("create profile: a name, empty or starting from another profile's rights; rename keeps the rights", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as { url: string; body: any }[] };
    globalThis.fetch = profileStub(log);
    const json = { "Content-Type": "application/json", "X-Graph-Explorer": "1" };
    const create = (body: unknown) => realFetch(`${base}/api/create`, { method: "POST", headers: json, body: JSON.stringify(body) });
    assert.equal((await create({ type: "profile", name: "Viewer", links: [] })).status, 201);
    assert.deepEqual(log.posts[0], { url: "/security/profiles", body: { name: "Viewer", credentials: [] } });
    assert.equal((await create({ type: "profile", name: "Contributor", links: [], fields: { copy_from: "prof-r" } })).status, 201);
    assert.deepEqual(log.posts[1].body.credentials, ["account-access", "annotation-delete", "dataverse-modification"], "starts from the other profile's rights");
    const dup = await create({ type: "profile", name: "default PROFILE", links: [] });
    assert.equal(dup.status, 400);
    assert.match((await dup.json()).error, /There is already a profile named "Default profile"/);

    const put = await realFetch(`${base}/api/node`, { method: "PUT", headers: json, body: JSON.stringify({ type: "profile", id: "prof-r", name: "Researcher" }) });
    assert.equal(put.status, 200);
    assert.deepEqual(log.puts[0], { uri: "prof-r", name: "Researcher", credentials: ["account-access", "annotation-delete", "dataverse-modification"] });
  });
});

// ---------- variable groups and germplasm groups (probed on phis-test 2026-10-08) ----------
function collectionStub(log: { puts: any[]; posts: { url: string; body: any }[]; deletes: string[] }) {
  const vg = { uri: "vg-1", name: "Drone traits", description: "From the drone", variables: [{ uri: "var-1", name: "Height" }] };
  const gg = { uri: "gg-1", name: "Panel A", description: "Core panel", germplasm_count: 2 };
  const members = [{ uri: "g-1", name: "Annika", rdf_type: "vocabulary:Variety" }, { uri: "g-2", name: "Bjorke", rdf_type: "vocabulary:Variety" }];
  return (async (url: string, init?: RequestInit) => {
    const path = decodeURIComponent(url.replace(/^.*\/rest/, ""));
    const method = init?.method ?? "GET";
    const list = (rows: unknown[]) => jsonResponse(200, { result: rows });
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
    if (path.startsWith("/core/germplasm_group/search")) return list(path.includes("germplasm=g-1") ? [gg] : path.includes("name=") ? [] : [gg]);
    if (method === "POST") { log.posts.push({ url: path, body: JSON.parse(String(init?.body)) }); return jsonResponse(201, { result: "https://phis.pheno.no/id/made" }); }
    if (method === "PUT") { log.puts.push({ url: path, body: JSON.parse(String(init?.body)) }); return jsonResponse(200, { result: "ok" }); }
    if (method === "DELETE") { log.deletes.push(path); return jsonResponse(200, { result: "ok" }); }
    if (path.startsWith("/core/facilities?")) return list([]);
    if (path.startsWith("/core/variables_group?")) return list(path.includes("variableUri=var-1") ? [vg] : path.includes("name=") ? [] : [vg]);
    if (path === "/core/variables_group/vg-1") return jsonResponse(200, { result: vg });
    if (path === "/core/germplasm_group/gg-1") return jsonResponse(200, { result: gg });
    if (path.startsWith("/core/germplasm_group/gg-1/germplasm")) return list(members);
    if (path === "/core/variables/var-1") return jsonResponse(200, { result: { uri: "var-1", name: "Height", datatype: "http://www.w3.org/2001/XMLSchema#decimal" } });
    if (path.startsWith("/core/data/count")) return jsonResponse(200, { result: 0 });
    if (path === "/core/germplasm/g-1") return jsonResponse(200, { result: { uri: "g-1", name: "Annika", rdf_type: "vocabulary:Variety" } });
    if (path.startsWith("/core/germplasm/g-1/experiments") || path.startsWith("/core/germplasm?species=")) return list([]);
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;
}
const sendJson = (base: string, path: string, method: string, body: unknown) =>
  realFetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("variable group: members are its own `variables`; link adds and keeps the rest, unlink removes one, rename sends everything back; a variable lists its groups", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as any[], deletes: [] as string[] };
    globalThis.fetch = collectionStub(log);
    const d = await detailOf(base, "variable_group", "vg-1");
    assert.deepEqual(d.actions, ["rename", "delete", "link"]);
    assert.deepEqual(groupItems(d, "Variables"), [["variable", "Height"]]);
    assert.deepEqual(groupItems(await detailOf(base, "variable", "var-1"), "In variable groups"), [["variable_group", "Drone traits"]]);

    const linked = await (await sendJson(base, "/api/link", "POST", { items: [{ type: "variable_group", id: "vg-1" }, { type: "variable", id: "var-2" }, { type: "variable", id: "var-1" }] })).json();
    assert.deepEqual(linked, { ok: true, linkedPairs: 1, alreadyLinked: 1 });
    assert.deepEqual(log.puts[0].body.variables, ["var-1", "var-2"], "the whole list goes back — an update replaces it");

    log.puts.length = 0;
    await sendJson(base, "/api/node", "PUT", { type: "variable_group", id: "vg-1", unlink: { field: "variables", uri: "var-1" } });
    assert.deepEqual(log.puts[0].body.variables, []);
    log.puts.length = 0;
    await sendJson(base, "/api/node", "PUT", { type: "variable_group", id: "vg-1", name: "Drone" });
    assert.deepEqual([log.puts[0].body.name, log.puts[0].body.variables, log.puts[0].body.description], ["Drone", ["var-1"], "From the drone"]);
  });
});

test("create variable group: from selected variables or alone; a taken name is refused; delete removes only the group", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as any[], deletes: [] as string[] };
    globalThis.fetch = collectionStub(log);
    const ok = await sendJson(base, "/api/create", "POST", { type: "variable_group", name: "New set", links: [{ type: "variable", id: "var-1" }, { type: "variable", id: "var-2" }], fields: { description: "d" } });
    assert.equal(ok.status, 201, await ok.clone().text());
    assert.deepEqual(log.posts[0], { url: "/core/variables_group", body: { name: "New set", variables: ["var-1", "var-2"], description: "d" } });
    const inner = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) =>
      /variables_group\?.*name=/.test(decodeURIComponent(url)) ? jsonResponse(200, { result: [{ uri: "vg-9", name: "Drone traits" }] }) : inner(url, init)) as typeof fetch;
    const dup = await sendJson(base, "/api/create", "POST", { type: "variable_group", name: "drone traits", links: [] });
    assert.equal(dup.status, 400);
    assert.match((await dup.json()).error, /already a variable group named "Drone traits"/);
    assert.equal((await realFetch(`${base}/api/node?type=variable_group&id=vg-1`, { method: "DELETE" })).status, 200);
    assert.deepEqual(log.deletes, ["/core/variables_group/vg-1"]);
  });
});

test("germplasm group: members come from /germplasm and go back as `germplasm_list`; link keeps the rest and skips duplicates, unlink removes one; a germplasm lists its groups", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as any[], deletes: [] as string[] };
    globalThis.fetch = collectionStub(log);
    const d = await detailOf(base, "germplasm_group", "gg-1");
    assert.deepEqual(d.actions, ["rename", "delete", "link"]);
    assert.deepEqual(groupItems(d, "Germplasm"), [["germplasm", "Annika"], ["germplasm", "Bjorke"]]);
    assert.equal(d.relations.find((r: any) => r.label === "Germplasm").field, "member", "members have an × like other links");
    assert.deepEqual(groupItems(await detailOf(base, "germplasm", "g-1"), "In germplasm groups"), [["germplasm_group", "Panel A"]]);

    const items = (...ids: string[]) => [{ type: "germplasm_group", id: "gg-1" }, ...ids.map((id) => ({ type: "germplasm", id }))];
    const linked = await (await sendJson(base, "/api/link", "POST", { items: items("g-1", "g-3") })).json();
    assert.deepEqual(linked, { ok: true, linkedPairs: 1, alreadyLinked: 1 });
    assert.deepEqual(log.puts[0].body, { uri: "gg-1", name: "Panel A", description: "Core panel", germplasm_list: ["g-1", "g-2", "g-3"] });

    log.puts.length = 0;
    await sendJson(base, "/api/node", "PUT", { type: "germplasm_group", id: "gg-1", unlink: { field: "member", uri: "g-1" } });
    assert.deepEqual(log.puts[0].body.germplasm_list, ["g-2"]);
    log.puts.length = 0;
    await sendJson(base, "/api/node", "PUT", { type: "germplasm_group", id: "gg-1", name: "Panel B" });
    assert.deepEqual([log.puts[0].body.name, log.puts[0].body.germplasm_list], ["Panel B", ["g-1", "g-2"]], "a rename must not drop the members");
  });
});

test("create germplasm group: from selected germplasm or alone; the lists are browsable", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as any[], deletes: [] as string[] };
    globalThis.fetch = collectionStub(log);
    const ok = await sendJson(base, "/api/create", "POST", { type: "germplasm_group", name: "Panel C", links: [{ type: "germplasm", id: "g-1" }] });
    assert.equal(ok.status, 201, await ok.clone().text());
    assert.deepEqual(log.posts.find((p) => p.url === "/core/germplasm_group"), { url: "/core/germplasm_group", body: { name: "Panel C", germplasm_list: ["g-1"] } });
    assert.deepEqual(await (await realFetch(`${base}/api/germplasm-groups`)).json(), [{ id: "gg-1", type: "germplasm_group", label: "Panel A" }]);
    assert.deepEqual(await (await realFetch(`${base}/api/variable-groups`)).json(), [{ id: "vg-1", type: "variable_group", label: "Drone traits" }]);
  });
});

test("facility variable groups: the facility holds the link (`variableGroups`), link keeps the rest, unlink removes one; the group page lists its facilities", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as any[], deletes: [] as string[] };
    const inner = collectionStub(log);
    const fac = { uri: "fac-1", name: "Greenhouse 1", rdf_type: "vocabulary:Greenhouse", organizations: [], sites: [], address: null, variableGroups: [{ uri: "vg-9", name: "Other" }] };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const path = decodeURIComponent(url.replace(/^.*\/rest/, ""));
      if ((init?.method ?? "GET") === "GET" && path.startsWith("/core/facilities?")) return jsonResponse(200, { result: [{ ...fac, variableGroups: [...fac.variableGroups, { uri: "vg-1", name: "Drone traits" }] }] });
      if ((init?.method ?? "GET") === "GET" && path === "/core/facilities/fac-1") return jsonResponse(200, { result: fac });
      if (path.startsWith("/core/devices?")) return jsonResponse(200, { result: [] });
      return inner(url, init);
    }) as typeof fetch;
    assert.deepEqual(groupItems(await detailOf(base, "facility", "fac-1"), "Variable groups"), [["variable_group", "Other"]]);
    assert.deepEqual(groupItems(await detailOf(base, "variable_group", "vg-1"), "Facilities"), [["facility", "Greenhouse 1"]]);
    const linked = await (await sendJson(base, "/api/link", "POST", { items: [{ type: "facility", id: "fac-1" }, { type: "variable_group", id: "vg-1" }] })).json();
    assert.deepEqual(linked, { ok: true, linkedPairs: 1, alreadyLinked: 0 });
    assert.deepEqual(log.puts[0].body.variableGroups, ["vg-9", "vg-1"]);
    log.puts.length = 0;
    await sendJson(base, "/api/node", "PUT", { type: "facility", id: "fac-1", unlink: { field: "variableGroups", uri: "vg-9" } });
    assert.deepEqual(log.puts[0].body.variableGroups, []);
  });
});

test("events: created about the selected things (list POST, needs a target, a kind and a day); targets are told apart by kind; link/unlink do a full update; the last target can't be removed; a move is deleted through the moves endpoint", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as { url: string; body: any }[], deletes: [] as string[] };
    const ev: Record<string, any> = {
      "ev-1": { uri: "ev-1", rdf_type: "oeev:Irrigation", rdf_type_name: "Irrigation", is_instant: true, end: "2026-10-08T12:00:00+00:00", description: "Watered", targets: ["dev-1", "so-1"], relations: [] },
      "mv-1": { uri: "mv-1", rdf_type: "oeev:Move", rdf_type_name: "Move", is_instant: true, end: "2026-01-01T00:00Z", targets: ["dev-1"], relations: [] },
    };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const path = decodeURIComponent(url.replace(/^.*\/rest/, ""));
      const method = init?.method ?? "GET";
      const list = (rows: unknown[]) => jsonResponse(200, { result: rows });
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (method === "POST") { log.posts.push({ url: path, body: JSON.parse(String(init?.body)) }); return jsonResponse(201, { result: ["ev-new"] }); }
      if (method === "PUT") { log.puts.push({ url: path, body: JSON.parse(String(init?.body)) }); return jsonResponse(200, { result: "ok" }); }
      if (method === "DELETE") { log.deletes.push(path); return jsonResponse(200, { result: "ok" }); }
      if (path.startsWith("/core/devices?")) return list([{ uri: "dev-1", name: "Camera" }]);
      if (path.startsWith("/core/facilities?")) return list([{ uri: "fac-1", name: "Greenhouse" }]);
      if (path === "/core/facilities/fac-1") return jsonResponse(200, { result: { uri: "fac-1", name: "Greenhouse" } });
      if (path === "/core/scientific_objects/so-1") return jsonResponse(200, { result: { uri: "so-1", name: "Plant 1" } });
      let m: RegExpMatchArray | null;
      if ((m = path.match(/^\/core\/events\/moves\/(.+)$/)) && ev[m[1]]) return jsonResponse(200, { result: { ...ev[m[1]], location: { from: null, to: "fac-1" } } });
      if ((m = path.match(/^\/core\/events\/([^/]+)(\/details)?$/)) && ev[m[1]]) return jsonResponse(200, { result: ev[m[1]] });
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const d = await detailOf(base, "event", "ev-1");
    assert.deepEqual(d.actions, ["rename", "delete", "link"]);
    { const mv = await detailOf(base, "event", "mv-1"); assert.deepEqual(mv.actions, ["delete"], JSON.stringify(mv)); }
    assert.deepEqual(groupItems(d, "Scientific objects"), [["scientific_object", "Plant 1"]]);
    assert.deepEqual(groupItems(d, "Devices"), [["device", "Camera"]]);

    const create = (body: unknown) => sendJson(base, "/api/create", "POST", body);
    const fields = { rdf_type: "oeev:Irrigation", date: "2026-10-08" };
    assert.match((await (await create({ type: "event", name: "x", links: [], fields })).json()).error, /Select what the event is about/);
    assert.equal((await create({ type: "event", name: "x", links: [{ type: "device", id: "dev-1" }], fields: { rdf_type: "oeev:Move", date: "2026-10-08" } })).status, 400, "moves are made by moving a device");
    const ok = await create({ type: "event", name: "Watered", links: [{ type: "device", id: "dev-1" }, { type: "facility", id: "fac-1" }], fields });
    assert.equal(ok.status, 201, await ok.clone().text());
    assert.deepEqual(log.posts[0], { url: "/core/events", body: [{ rdf_type: "oeev:Irrigation", is_instant: true, end: "2026-10-08T12:00:00+00:00", description: "Watered", targets: ["dev-1", "fac-1"] }] });

    const linked = await (await sendJson(base, "/api/link", "POST", { items: [{ type: "event", id: "ev-1" }, { type: "facility", id: "fac-1" }] })).json();
    assert.deepEqual(linked, { ok: true, linkedPairs: 1, alreadyLinked: 0 });
    assert.deepEqual(await (await sendJson(base, "/api/link", "POST", { items: [{ type: "event", id: "ev-1" }, { type: "device", id: "dev-1" }] })).json(), { ok: true, linkedPairs: 0, alreadyLinked: 1 });
    assert.deepEqual(log.puts[0].body.targets, ["dev-1", "so-1", "fac-1"]);
    assert.equal(log.puts[0].body.description, "Watered");
    log.puts.length = 0;
    assert.equal((await sendJson(base, "/api/node", "PUT", { type: "event", id: "ev-1", name: "Watered twice" })).status, 200);
    assert.deepEqual([log.puts[0].body.description, log.puts[0].body.targets, log.puts[0].body.end], ["Watered twice", ["dev-1", "so-1"], "2026-10-08T12:00:00+00:00"], "a rename keeps the targets and the date");
    assert.equal((await sendJson(base, "/api/node", "PUT", { type: "event", id: "mv-1", name: "x" })).status, 400, "a move is not renamed");

    log.puts.length = 0;
    await sendJson(base, "/api/node", "PUT", { type: "event", id: "ev-1", unlink: { field: "targets_device", uri: "dev-1" } });
    assert.deepEqual(log.puts[0].body.targets, ["so-1"]);
    ev["ev-1"].targets = ["so-1"];
    log.puts.length = 0;
    const last = await sendJson(base, "/api/node", "PUT", { type: "event", id: "ev-1", unlink: { field: "targets_scientific_object", uri: "so-1" } });
    assert.equal(last.status, 400);
    assert.equal(log.puts.length, 0);
    assert.equal((await sendJson(base, "/api/node", "PUT", { type: "event", id: "mv-1", unlink: { field: "targets_device", uri: "dev-1" } })).status, 400, "a move changes by moving the device");

    assert.equal((await realFetch(`${base}/api/node?type=event&id=mv-1`, { method: "DELETE" })).status, 200);
    assert.equal((await realFetch(`${base}/api/node?type=event&id=ev-1`, { method: "DELETE" })).status, 200);
    assert.deepEqual(log.deletes, ["/core/events/moves/mv-1", "/core/events/ev-1"]);
  });
});

test("notes: created about the selected things (text, kind and a target required); targets are told apart by where they live; link/unlink do a full update and the page reads fresh; a target's page lists its notes; rename edits the text", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as { url: string; body: any }[], deletes: [] as string[] };
    const notes: Record<string, any> = { "n-1": { uri: "n-1", description: "Lens is dusty", motivation: { uri: "oa:commenting", name: "commenting" }, targets: ["dev-1", "var-1", "fac-1"], published: "2026-10-08T08:00:00Z" } };
    const found: Record<string, any> = {
      "dev-1": { name: "Camera", context: "https://p/set/device" }, "var-1": { name: "Height", context: "https://p/set/variable" },
      "fac-1": { name: "Greenhouse", context: "https://p/set/organization" }, "x-1": { name: "Who knows", context: "https://p/set/mystery" },
    };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const path = decodeURIComponent(url.replace(/^.*\/rest/, ""));
      const method = init?.method ?? "GET";
      const list = (rows: unknown[]) => jsonResponse(200, { result: rows });
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (method === "POST") { log.posts.push({ url: path, body: JSON.parse(String(init?.body)) }); return jsonResponse(201, { result: "n-new" }); }
      if (method === "PUT") { log.puts.push({ url: path, body: JSON.parse(String(init?.body)) }); return jsonResponse(200, { result: "ok" }); }
      if (method === "DELETE") { log.deletes.push(path); return jsonResponse(200, { result: "ok" }); }
      let m: RegExpMatchArray | null;
      if ((m = path.match(/^\/core\/annotations\/(.+)$/))) return jsonResponse(200, { result: notes[m[1]] });
      if (path.startsWith("/core/annotations?")) return list(path.includes("target=dev-1") ? [notes["n-1"]] : []);
      if ((m = path.match(/^\/core\/uri_search\/(.+)$/))) return found[m[1]] ? jsonResponse(200, { result: found[m[1]] }) : jsonResponse(404, { result: { message: "nope" } });
      if (path.startsWith("/core/organisations")) return list([]);
      if (path.startsWith("/core/sites?")) return list([]);
      if (path.startsWith("/core/facilities?")) return list([{ uri: "fac-1", name: "Greenhouse" }]);
      if (path === "/core/devices/dev-1") return jsonResponse(200, { result: { uri: "dev-1", name: "Camera" } });
      if (path.startsWith("/core/devices?") || path.startsWith("/core/events")) return list([]);
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const d = await detailOf(base, "annotation", "n-1");
    assert.deepEqual(d.actions, ["rename", "delete", "link"]);
    assert.deepEqual(d.facts, [{ label: "Kind", value: "commenting" }, { label: "Text", value: "Lens is dusty" }, { label: "Written", value: "2026-10-08" }]);
    assert.deepEqual(groupItems(d, "Devices"), [["device", "Camera"]]);
    assert.deepEqual(groupItems(d, "Variables"), [["variable", "Height"]]);
    assert.deepEqual(groupItems(d, "Facilities"), [["facility", "Greenhouse"]], "the organization graph is told apart through the facility list");
    assert.deepEqual(groupItems(await detailOf(base, "device", "dev-1"), "Annotations"), [["annotation", "Lens is dusty"]], "a target's page lists its notes");

    const create = (body: unknown) => sendJson(base, "/api/create", "POST", body);
    const fields = { motivation: "oa:commenting" };
    assert.match((await (await create({ type: "annotation", name: "x", links: [], fields })).json()).error, /Select what the annotation is about/);
    assert.equal((await create({ type: "annotation", name: "x", links: [{ type: "device", id: "dev-1" }] })).status, 400, "the kind is asked, never defaulted");
    const ok = await create({ type: "annotation", name: "Checked it", links: [{ type: "device", id: "dev-1" }, { type: "variable", id: "var-1" }], fields });
    assert.equal(ok.status, 201, await ok.clone().text());
    assert.deepEqual(log.posts[0], { url: "/core/annotations", body: { description: "Checked it", motivation: "oa:commenting", targets: ["dev-1", "var-1"] } });

    log.puts.length = 0;
    const linked = await (await sendJson(base, "/api/link", "POST", { items: [{ type: "annotation", id: "n-1" }, { type: "variable", id: "var-2" }, { type: "variable", id: "var-1" }] })).json();
    assert.deepEqual(linked, { ok: true, linkedPairs: 1, alreadyLinked: 1 });
    assert.deepEqual(log.puts[0].body, { uri: "n-1", description: "Lens is dusty", motivation: "oa:commenting", targets: ["dev-1", "var-1", "fac-1", "var-2"] });

    log.puts.length = 0;
    await sendJson(base, "/api/node", "PUT", { type: "annotation", id: "n-1", name: "Clean now" });
    assert.equal(log.puts[0].body.description, "Clean now");
    assert.deepEqual(log.puts[0].body.targets, ["dev-1", "var-1", "fac-1"]);
    notes["n-1"].targets = ["dev-1"];
    log.puts.length = 0;
    assert.equal((await sendJson(base, "/api/node", "PUT", { type: "annotation", id: "n-1", unlink: { field: "targets_device", uri: "dev-1" } })).status, 400, "the last target can't go");
    assert.equal(log.puts.length, 0);
  });
});

test("provenance agents: devices and people that made the data go in `prov_agent` (several, kept on rename and on the next link); unlink removes one; the person route accepts a provenance", async () => {
  await withServer(async (base) => {
    const log = { puts: [] as any[], posts: [] as any[], deletes: [] as string[] };
    const prov: any = { uri: "pv-1", name: "Import", description: "d", prov_activity: [{ rdf_type: "prov:Activity", start_date: "2026-01-01T00:00:00Z" }], prov_agent: [{ uri: "dev-1", rdf_type: "vocabulary:Device", settings: null }] };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const path = decodeURIComponent(url.replace(/^.*\/rest/, ""));
      const method = init?.method ?? "GET";
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (method === "PUT") { log.puts.push(JSON.parse(String(init?.body))); return jsonResponse(200, { result: "ok" }); }
      if (path === "/core/provenances/pv-1") return jsonResponse(200, { result: prov });
      if (path === "/core/devices/dev-1") return jsonResponse(200, { result: { uri: "dev-1", name: "Camera" } });
      if (path === "/security/persons/per-1") return jsonResponse(200, { result: { uri: "per-1", first_name: "Anna", last_name: "Berg" } });
      if (path.startsWith("/core/annotations?")) return jsonResponse(200, { result: [] });
      if (path.startsWith("/core/data/count")) return jsonResponse(200, { result: 0 });
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;
    assert.deepEqual(groupItems(await detailOf(base, "provenance", "pv-1"), "Made with"), [["device", "Camera"]]);

    const linked = await (await sendJson(base, "/api/link", "POST", { items: [{ type: "provenance", id: "pv-1" }, { type: "person", id: "per-1" }] })).json();
    assert.deepEqual(linked, { ok: true, linkedPairs: 1, alreadyLinked: 0 });
    assert.deepEqual(log.puts[0], { uri: "pv-1", name: "Import", description: "d", prov_activity: prov.prov_activity, prov_agent: [{ uri: "dev-1", rdf_type: "vocabulary:Device", settings: null }, { uri: "per-1", rdf_type: "vocabulary:Operator", settings: null }] });

    prov.prov_agent = log.puts[0].prov_agent;
    log.puts.length = 0;
    await sendJson(base, "/api/node", "PUT", { type: "provenance", id: "pv-1", unlink: { field: "agents_device", uri: "dev-1" } });
    assert.deepEqual(log.puts[0].prov_agent.map((a: any) => a.uri), ["per-1"], "only the device goes; the person stays");
    log.puts.length = 0;
    await sendJson(base, "/api/node", "PUT", { type: "provenance", id: "pv-1", name: "Import 2" });
    assert.equal(log.puts[0].prov_agent.length, 2, "a rename keeps the agents");
  });
});

test("link device + facility with a position: it goes on the move as text; the same facility with a NEW position is a new move, the same position is not", async () => {
  await withServer(async (base) => {
    const log = devLog();
    globalThis.fetch = deviceStub(log);
    const post = (position?: string) => realFetch(`${base}/api/link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: [{ type: "device", id: DEV }, { type: "facility", id: FAC1 }], date: "2026-10-01", ...(position !== undefined ? { position } : {}) }) });
    assert.deepEqual(await (await post("  bench 2 ")).json(), { ok: true, linkedPairs: 1, alreadyLinked: 0 }, "already in the facility, but the position is new");
    assert.deepEqual(log.posts[0].body[0].targets_positions, [{ target: DEV, position: { text: "bench 2" } }]);
    log.posts.length = 0;
    assert.deepEqual(await (await post("")).json(), { ok: true, linkedPairs: 0, alreadyLinked: 1 }, "no position given = nothing to change");
    assert.equal(log.posts.length, 0);
  });
});

test("delete an experiment and everything in it: the preview counts, the name must be typed, then values (per variable), empty per-import provenances (general ones stay), plants then trays (a shared object only leaves this experiment), factors, tidied notes, the experiment — in that order", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    const E = "exp-1";
    const objs = [
      { uri: "so-tray", name: "Tray 31", rdf_type_name: "Tray" }, { uri: "so-a", name: "PB001", rdf_type_name: "Plant" }, { uri: "so-b", name: "PB002", rdf_type_name: "Plant" },
    ];
    const notes = [
      { uri: "n-only", description: "import note", motivation: { uri: "oa:describing" }, targets: [E, "prov-1"] },
      { uri: "n-both", description: "also a device", motivation: { uri: "oa:commenting" }, targets: [E, "dev-1"] },
    ];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const path = decodeURIComponent(url.replace(/^.*\/rest/, ""));
      const method = init?.method ?? "GET";
      const list = (rows: unknown[]) => jsonResponse(200, { result: rows });
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (method !== "GET" && !path.startsWith("/core/data/count")) { calls.push(`${method} ${path}${method === "PUT" ? ` ${JSON.stringify(JSON.parse(String(init?.body)).targets)}` : ""}`); return jsonResponse(200, { result: "ok" }); }
      if (path.startsWith("/core/data/count")) return jsonResponse(200, { result: path.includes("provenances=") ? 0 : 336 });
      if (path === `/core/experiments/${E}`) return jsonResponse(200, { result: { uri: E, name: "Trial" } });
      if (path.startsWith(`/core/scientific_objects?experiment=${E}`)) return list(objs);
      if (path.startsWith("/core/scientific_objects?experiment=")) return list([objs[1]]); // exp-2 also holds PB001
      if (path.startsWith("/core/experiments?")) return list([{ uri: E, name: "Trial" }, { uri: "exp-2", name: "Other" }]);
      if (path === `/core/experiments/${E}/factors`) return list([{ uri: "f-1", name: "Replicate", experiment: E }]);
      if (path === "/core/experiments/factors/f-1/experiments") return list([{ uri: E, name: "Trial" }]); // used by this experiment only
      if (path.startsWith(`/core/experiments/${E}/provenances`)) return list([
        { uri: "prov-1", name: "Import", description: "Imported from TraitFinder by the Graph Explorer: 336 values" },
        { uri: "prov-gen", name: "PlantEye_Parameters", description: "Plant phenotypic parameters" },
      ]);
      if (path.startsWith("/core/datafiles?")) return list([]);
      if (path === `/core/experiments/${E}/variables`) return list([{ uri: "var-1" }, { uri: "var-2" }]);
      if (path.startsWith("/core/annotations?target=")) return list(path.includes(`target=${E}`) ? notes : path.includes("target=prov-1") ? [notes[0]]
        : path.includes("target=prov-gen") ? [{ uri: "n-gen", description: "about the general provenance", targets: ["prov-gen"] }] : []); // kept, so not counted
      if (path.match(/^\/core\/scientific_objects\/so-[a-z]+\/experiments/)) return list([{ experiment: E, experiment_name: "Trial" }]);
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const prev = await (await realFetch(`${base}/api/experiment-delete/preview?id=${E}`)).json();
    assert.deepEqual(prev, { name: "Trial", objects: 3, trays: 1, shared: 1, files: 0, scans: 0, values: 336, factors: 1, unlinked: [], blocked: [], provenances: ["Import", "PlantEye_Parameters"], notes: 2 });
    assert.equal((await realFetch(`${base}/api/experiment-delete?id=${E}&name=nope`, { method: "DELETE" })).status, 400, "the name has to be typed");
    assert.equal((await realFetch(`${base}/api/experiment-delete?id=${E}&name=${encodeURIComponent("tri")}`, { method: "DELETE" })).status, 400, "part of a name is not the name");
    assert.deepEqual(calls, [], "nothing deleted yet");

    const res = await realFetch(`${base}/api/experiment-delete?id=${E}&name=${encodeURIComponent("Trial")}`, { method: "DELETE" });
    assert.equal(res.status, 200, await res.clone().text());
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.at(-1), { result: { name: "Trial", files: 0, unlinked: 0, variables: 2, values: 336, provenances: 1, kept: ["PlantEye_Parameters"], removed: 1, deleted: 2, factors: 1, notes: 1 } });
    assert.deepEqual(calls, [
      `DELETE /core/data?experiment=${E}&variable=var-1`, `DELETE /core/data?experiment=${E}&variable=var-2`,
      "DELETE /core/provenances/prov-1",
      `DELETE /core/scientific_objects/so-a?experiment=${E}`, // also in exp-2: leaves this experiment only
      `DELETE /core/scientific_objects/so-b?experiment=${E}`, "DELETE /core/scientific_objects/so-b", // only here: its copy, then the object
      `DELETE /core/scientific_objects/so-tray?experiment=${E}`, "DELETE /core/scientific_objects/so-tray",
      "DELETE /core/experiments/factors/f-1",
      "DELETE /core/annotations/n-only", // only about what is gone
      `PUT /core/annotations ${JSON.stringify(["dev-1"])}`, // also about a device: loses just the experiment
      `DELETE /core/experiments/${E}`,
    ]);
    assert.ok(!calls.some((c) => c.includes("prov-gen")), "a general provenance is never deleted");
  });
});

test("typing an experiment's name to confirm its delete: any dash, case and spacing are accepted, a different name is not", async () => {
  const { sameTypedName } = await import("../src/routes/experiment-delete.ts");
  const name = "PBar1x4 – TraitFinder – 2025-10-22";
  assert.equal(sameTypedName("PBar1x4 - TraitFinder - 2025-10-22", name), true, "a plain hyphen for the long dash");
  assert.equal(sameTypedName("  pbar1x4  —  traitfinder − 2025-10-22 ", name), true, "other dashes, case and spaces");
  assert.equal(sameTypedName("PBar1x4 - TraitFinder - 2025-10-23", name), false);
  assert.equal(sameTypedName("", name), false);
});

test("structure: a variable group whose members are histogram bins with values here is offered as a distribution — bins in order of their range, other groups left out", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (url.includes("/core/data/count")) return jsonResponse(200, { result: url.includes("variables=var-c") ? 0 : 5 });
      if (url.includes("/core/experiments/exp-6/variables")) return jsonResponse(200, { result: [
        { uri: "var-b", name: "NDVI [0.3:1]" }, { uri: "var-a", name: "NDVI [-1:0.3]" }, { uri: "var-h", name: "Height" }, { uri: "var-c", name: "Hue [0:25]" }] });
      if (url.includes("/core/experiments/exp-6/species")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/experiments/exp-6/factors")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/scientific_objects?experiment=exp-6")) return jsonResponse(200, { result: [], metadata: { pagination: { totalCount: 0 } } });
      if (url.includes("/core/variables_group/vg-ndvi")) return jsonResponse(200, { result: { uri: "vg-ndvi", name: "NDVI distribution", variables: [{ uri: "var-b", name: "NDVI [0.3:1]" }, { uri: "var-a", name: "NDVI [-1:0.3]" }] } });
      if (url.includes("/core/variables_group/vg-mixed")) return jsonResponse(200, { result: { uri: "vg-mixed", name: "Mixed", variables: [{ uri: "var-a", name: "NDVI [-1:0.3]" }, { uri: "var-h", name: "Height" }] } });
      if (url.includes("/core/variables_group/vg-hue")) return jsonResponse(200, { result: { uri: "vg-hue", name: "Hue distribution", variables: [{ uri: "var-c", name: "Hue [0:25]" }] } });
      if (url.includes("/core/variables_group?")) return jsonResponse(200, { result: [{ uri: "vg-mixed", name: "Mixed" }, { uri: "vg-ndvi", name: "NDVI distribution" }, { uri: "vg-hue", name: "Hue distribution" }] });
      if (url.endsWith("/core/experiments/exp-6")) return jsonResponse(200, { result: { uri: "exp-6", name: "Beans" } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const { structure } = await (await realFetch(`${base}/api/node-detail?type=experiment&id=exp-6`)).json();
    assert.deepEqual(structure.distributions, [{ id: "vg-ndvi", label: "NDVI distribution", bins: [{ id: "var-a", label: "-1 to 0.3", lo: -1, hi: 0.3 }, { id: "var-b", label: "0.3 to 1", lo: 0.3, hi: 1 }] }]);
  });
});

test("GET /api/experiment-distribution: a bin group's shares for every plant, one array per scan in the bins' order; a scan missing a bin is left out, not guessed; bad requests are refused", async () => {
  await withServer(async (base) => {
    let searchUrl = "";
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (url.includes("/core/variables_group/vg-ndvi")) return jsonResponse(200, { result: { uri: "vg-ndvi", name: "NDVI distribution", variables: [{ uri: "var-b", name: "NDVI [0.3:1]" }, { uri: "var-a", name: "NDVI [-1:0.3]" }] } });
      if (url.includes("/core/data/search")) {
        searchUrl = url;
        return jsonResponse(200, { result: [
          { date: "2025-10-22T12:54:51.000+0200", target: "so-p1", variable: "var-a", value: 30 },
          { date: "2025-10-22T12:54:51.000+0200", target: "so-p1", variable: "var-b", value: 70 },
          { date: "2025-10-22T13:10:00.000+0200", target: "so-p2", variable: "var-a", value: 40 },
          { date: "2025-10-22T13:10:00.000+0200", target: "so-p2", variable: "var-b", value: 60 },
          { date: "2025-10-23T08:00:00.000+0200", target: "so-p1", variable: "var-a", value: 20 },
          { date: "2025-10-23T08:00:00.000+0200", target: "so-p1", variable: "var-b", value: 80 },
          { date: "2025-10-23T08:05:00.000+0200", target: "so-p2", variable: "var-a", value: 10 },
        ] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const res = await realFetch(`${base}/api/experiment-distribution?experiment=exp-1&group=vg-ndvi`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.match(searchUrl, /variables=var-a/);
    assert.match(searchUrl, /variables=var-b/);
    assert.deepEqual(body.group, { id: "vg-ndvi", name: "NDVI distribution" });
    assert.deepEqual(body.bins, [{ id: "var-a", label: "-1 to 0.3", lo: -1, hi: 0.3 }, { id: "var-b", label: "0.3 to 1", lo: 0.3, hi: 1 }]);
    assert.deepEqual(body.columns.map((c: any) => c.key), ["2025-10-22", "2025-10-23"]);
    assert.deepEqual(body.plants, [
      { id: "so-p1", values: [[30, 70], [20, 80]] },
      { id: "so-p2", values: [[40, 60], null] },
    ]);
    assert.equal((await realFetch(`${base}/api/experiment-distribution?experiment=exp-1`)).status, 400);
  });
});

test("graph: reads share one rebuild and one cache, ?fresh does not bypass it, and any change drops it", async () => {
  await withServer(async (base) => {
    let reads = 0;
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/organisations")) reads++;
      return jsonResponse(200, { result: [], metadata: { pagination: { totalCount: 0 } } });
    }) as typeof fetch;
    await Promise.all([realFetch(`${base}/api/graph`), realFetch(`${base}/api/graph`)]);
    assert.equal(reads, 1, "two simultaneous reads, one rebuild");
    await realFetch(`${base}/api/graph?fresh=1`);
    assert.equal(reads, 1, "?fresh=1 is ignored");
    await realFetch(`${base}/api/link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    await realFetch(`${base}/api/graph`);
    assert.equal(reads, 2, "a change drops the cached picture");
  });
});

test("graph: a read that comes after a change does not join a rebuild that began before it", async () => {
  await withServer(async (base) => {
    let reads = 0, release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/organisations") && ++reads === 1) await gate; // the first rebuild is slow
      return jsonResponse(200, { result: [], metadata: { pagination: { totalCount: 0 } } });
    }) as typeof fetch;
    const change = () => realFetch(`${base}/api/link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    await change(); // starts from an empty cache, whatever an earlier test left
    const first = realFetch(`${base}/api/graph`);
    await new Promise((r) => setTimeout(r, 50));
    await change();
    const second = realFetch(`${base}/api/graph`);
    await new Promise((r) => setTimeout(r, 50));
    release();
    await Promise.all([first, second]);
    assert.equal(reads, 2, "the read after the change started its own rebuild");
  });
});

test("graph: people, groups and factors are nodes, linked through device, experiment and group fields", async () => {
  await withServer(async (base) => {
    const page = (result: unknown[]) => jsonResponse(200, { result, metadata: { pagination: { totalCount: result.length } } });
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/security/persons")) return page([{ uri: "p:1", first_name: "Ada", last_name: "Lovelace", account: "acc:1" }, { uri: "p:2", first_name: "Solo", last_name: "Person" }]);
      if (url.includes("/security/groups")) return page([{ uri: "g:1", name: "Researchers", user_profiles: [{ user_uri: "acc:1", profile_uri: "pr:1" }, { user_uri: "acc:unknown" }] }]);
      if (url.includes("/security/profiles")) return page([{ uri: "pr:1", name: "Researcher profile" }]);
      if (url.includes("/core/documents")) return page([{ uri: "doc:1", title: "Imported dataset", targets: ["e:1", "batch:mongo"] }]);
      if (url.includes("/core/experiments/factors/")) return jsonResponse(200, { result: { uri: "f:1", name: "Temperature", exact_match: ["u:1", "http://example.org/not-a-unit"], levels: [{ uri: "lv:1", name: "Dry" }] } });
      if (url.includes("/core/experiments/factors")) return page([{ uri: "f:1", name: "Temperature" }]);
      if (url.includes("/core/species")) return page([{ uri: "s:1", name: "barley" }, { uri: "s:unused", name: "banana" }]);
      if (url.includes("/core/germplasm")) return page([{ uri: "gm:1", name: "Golden", species: "s:1" }, { uri: "gm:2", name: "Plumage", species: "s:1" }]);
      if (url.includes("/core/experiments/e%3A1")) return jsonResponse(200, { result: { uri: "e:1", name: "Exp", scientific_supervisors: ["p:1"], technical_supervisors: [], groups: ["g:1"], factors: ["f:1"], species: ["s:1"] } });
      if (url.includes("/core/experiments?")) return page([{ uri: "e:1", name: "Exp" }]);
      if (url.includes("/core/devices/d%3A1")) return jsonResponse(200, { result: { uri: "d:1", name: "Camera", relations: [{ property: "vocabulary:measures", value: "v:1", inverse: false }, { property: "vocabulary:hasLens", value: "d:2", inverse: false }] } });
      if (url.includes("/core/devices?page_size=500")) return page([{ uri: "d:1", name: "Camera", person_in_charge: "p:1" }, { uri: "d:2", name: "No owner", person_in_charge: null }]);
      if (url.includes("/core/events")) return page([{ uri: "ev:1", rdf_type_name: "Move", end: "2026-07-12T22:00Z", description: "to the lab", targets: ["d:1", "so:1", "not-a-node"] }]);
      if (url.includes("/core/annotations")) return page([{ uri: "an:1", description: "A note", targets: ["e:1"] }]);
      if (url.includes("/security/accounts")) return page([{ uri: "acc:1", email: "ada@example.org", linked_person: "p:1" }]);
      if (url.includes("/core/variables_group")) return page([{ uri: "vg:1", name: "Drone traits", variables: ["v:1"] }]);
      if (url.includes("/core/variables?")) return page([{ uri: "v:1", name: "Height", entity: { uri: "en:1", name: "Plant" }, unit: { uri: "u:1", name: "mm" }, entity_of_interest: null }]);
      if (url.includes("/core/entities?")) return page([{ uri: "en:1", name: "Plant" }]);
      if (url.includes("/core/units")) return page([{ uri: "u:1", name: "mm" }]);
      // The export of an experiment's objects is a CSV: two header lines (property, label), then a row per object with the uris of its factor level, germplasm and parent.
      if (url.includes("/core/scientific_objects/export")) return new Response('"uri","type","vocabulary:hasFactorLevel","vocabulary:hasGermplasm","vocabulary:isPartOf"\n"uri","type","Factor level","Germplasm","is part of"\n"so:1","vocabulary:Plant","lv:1","gm:1","so:2"\n', { status: 200 });
      if (url.includes("/core/scientific_objects")) return page(url.includes("experiment=") ? [{ uri: "so:1", name: "Plant 1" }] : [{ uri: "so:1", name: "Plant 1" }, { uri: "so:2", name: "Loose plot" }]);
      return page([]);
    }) as typeof fetch;
    await realFetch(`${base}/api/link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); // empty cache
    const body = await (await realFetch(`${base}/api/graph`)).json();
    const types = Object.fromEntries(body.nodes.map((n: any) => [n.id, n.type]));
    assert.deepEqual(types, { "e:1": "experiment", "d:1": "device", "d:2": "device", "p:1": "person", "p:2": "person", "g:1": "group", "f:1": "factor", "s:1": "species", "so:1": "scientific_object", "so:2": "scientific_object", "v:1": "variable", "en:1": "entity", "u:1": "unit", "vg:1": "variable_group", "gm:1": "germplasm", "gm:2": "germplasm", "ev:1": "event", "an:1": "annotation", "acc:1": "account", "lv:1": "factor_level", "pr:1": "profile", "doc:1": "document" });
    assert.equal(body.nodes.find((n: any) => n.id === "ev:1").label, "Move · 2026-07-12 · to the lab", "an event is named by its kind, its date and what it says");
    assert.equal(body.nodes.find((n: any) => n.id === "e:1").count, 1, "an experiment says how many objects it holds");
    assert.equal(body.nodes.find((n: any) => n.id === "s:1").count, 2, "a species says how many germplasm it has; one nobody uses is not a node");
    assert.equal(body.nodes.find((n: any) => n.id === "p:1").label, "Ada Lovelace");
    const links = body.edges.map((e: any) => [e.source, e.target].sort().join(" ")).sort();
    assert.deepEqual(links, ["acc:1 g:1", "acc:1 p:1", "an:1 e:1", "d:1 d:2", "d:1 ev:1", "d:1 p:1", "d:1 v:1", "doc:1 e:1", "e:1 f:1", "e:1 g:1", "e:1 p:1", "e:1 s:1", "e:1 so:1", "en:1 v:1", "ev:1 so:1", "f:1 lv:1", "f:1 u:1", "g:1 p:1", "g:1 pr:1", "gm:1 s:1", "gm:1 so:1", "gm:2 s:1", "lv:1 so:1", "so:1 so:2", "u:1 v:1", "v:1 vg:1"], "device owner, supervisor, group, factor, and a group's member through the account; the unknown account and the unowned device add nothing");
  });
});

// ---- a factor shared by several experiments (PHIS allows it; probed 2026-11-09) ----
// Trial A made the factor Drought; Trial B has it linked in. PHIS's `/experiments/exp-b/factors` lists only the factors made
// in B (none), so B's own `factors` field is what names the shared one. `holders` = the experiments that hold Drought.
function sharedFactorStub(calls: string[], opts: { holders?: string[]; bFactors?: string[]; empty?: boolean } = {}) {
  const holders = opts.holders ?? ["exp-a", "exp-b"];
  const nameOf = (u: string) => (u === "exp-a" ? "Trial A" : "Trial B");
  const aDto = { uri: "fac-a", name: "Drought", experiment: "exp-a", levels: [{ uri: "lv-1", name: "Dry" }] };
  const expDto = (u: string) => ({ uri: u, name: nameOf(u), objective: "o", start_date: "2026-01-01", is_public: true, organisations: [], facilities: [], projects: [], scientific_supervisors: [], technical_supervisors: [], groups: [], factors: u === "exp-b" ? (opts.bFactors ?? ["fac-a"]) : ["fac-a"] });
  return (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = decodeURIComponent(url.replace(/^.*\/rest/, ""));
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
    if (path.startsWith("/core/datafiles?")) return jsonResponse(200, { result: [] });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
    if (method !== "GET" && !path.startsWith("/core/data/count")) { calls.push(`${method} ${path}${init?.body ? ` ${JSON.stringify(JSON.parse(String(init.body)).factors ?? null)}` : ""}`); return jsonResponse(200, { result: "ok" }); }
    if (path === "/core/experiments/factors/fac-a/experiments") return jsonResponse(200, { result: holders.map((u) => ({ uri: u, name: nameOf(u) })) });
    if (path === "/core/experiments/factors/fac-a") return jsonResponse(200, { result: aDto });
    if (path.startsWith("/core/experiments/factors?")) return jsonResponse(200, { result: [aDto] });
    if (path.startsWith("/core/experiments?")) return jsonResponse(200, { result: [{ uri: "exp-a", name: "Trial A" }, { uri: "exp-b", name: "Trial B" }] });
    if (path === "/core/experiments/exp-a/factors") return jsonResponse(200, { result: [aDto] });
    if (path === "/core/experiments/exp-b/factors") return jsonResponse(200, { result: [] }); // PHIS lists a factor only under the experiment it was made in
    if (path === "/core/experiments/exp-a" || path === "/core/experiments/exp-b") return jsonResponse(200, { result: expDto(path.split("/").pop()!) });
    if (path.match(/^\/core\/experiments\/exp-[ab]\/(variables|species|provenances)/)) return jsonResponse(200, { result: [] });
    if (path.includes("factor_levels=lv-1")) return jsonResponse(200, { result: [{ uri: "so-1", name: "Plant 1" }], metadata: { pagination: { totalCount: 1 } } });
    if (!opts.empty && path.startsWith("/core/scientific_objects?experiment=exp-b&page_size=500")) return jsonResponse(200, { result: [{ uri: "so-1", name: "Plant 1" }], metadata: { pagination: { totalCount: 1 } } });
    if (path.startsWith("/core/scientific_objects?experiment=")) return jsonResponse(200, { result: [], metadata: { pagination: { totalCount: 0 } } });
    if (path.startsWith("/core/data/count")) return jsonResponse(200, { result: 0 });
    if (path.startsWith("/core/annotations?target=")) return jsonResponse(200, { result: [] });
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;
}

test("an experiment shows a factor linked in from another experiment: by name, unlinkable, with its levels' plants in the structure", async () => {
  await withServer(async (base) => {
    globalThis.fetch = sharedFactorStub([]);
    const d = await (await realFetch(`${base}/api/node-detail?type=experiment&id=exp-b`)).json();
    const factors = d.relations.find((r: any) => r.label === "Factors");
    assert.deepEqual(factors, { label: "Factors", field: "factors", items: [{ id: "fac-a", type: "factor", label: "Drought" }] }, "named, and removable through the experiment's own field");
    assert.deepEqual(d.structure.factors.map((f: any) => [f.label, f.levels.map((l: any) => [l.label, l.plants.map((p: any) => p.label)])]), [["Drought", [["Drought: Dry", ["Plant 1"]]]]], "PHIS's own factor list for B is empty; the shared factor still gets its box");
    assert.match(d.deleteWarning, /Drought was made in another experiment: it is only unlinked from this one and stays there/);
    assert.equal(d.deleteBlocked, undefined);
  });
});

test("linking and unlinking an experiment and a factor writes the experiment's `factors`, from either side", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    globalThis.fetch = sharedFactorStub(calls, { bFactors: [] });
    const post = (path: string, items: unknown[]) => realFetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items, confirm: true }) });
    // the factor is picked first, the experiment second: the experiment still owns the link
    const link = await post("/api/link", [{ type: "factor", id: "fac-a" }, { type: "experiment", id: "exp-b" }]);
    assert.equal(link.status, 200, await link.clone().text());
    assert.deepEqual(calls, ['PUT /core/experiments ["fac-a"]']);
    calls.length = 0;
    globalThis.fetch = sharedFactorStub(calls);
    const un = await post("/api/unlink", [{ type: "experiment", id: "exp-b" }, { type: "factor", id: "fac-a" }]);
    assert.equal(un.status, 200, await un.clone().text());
    assert.deepEqual(calls, ["PUT /core/experiments []"], "B's record goes back without the factor; the factor itself is untouched");
  });
});

test("deleting an experiment that only shares a factor unlinks it first, so the factor survives (PHIS would delete it, and take it from every experiment)", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    globalThis.fetch = sharedFactorStub(calls, { empty: true });
    const res = await realFetch(`${base}/api/node?type=experiment&id=exp-b`, { method: "DELETE" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(calls, ["PUT /core/experiments []", "DELETE /core/experiments/exp-b"], "unlinked, then deleted; no DELETE ever reaches the factor");
  });
});

test("an experiment whose factor others use refuses to be deleted, and the factor refuses too, both saying who else uses it", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    globalThis.fetch = sharedFactorStub(calls);
    const exp = await realFetch(`${base}/api/node?type=experiment&id=exp-a`, { method: "DELETE" });
    assert.equal(exp.status, 409);
    assert.match((await exp.json()).error, /the factor Drought, which Trial B also uses: deleting it would take the factor from them\. Unlink the factor from that experiment first/);
    const fac = await realFetch(`${base}/api/node?type=factor&id=fac-a`, { method: "DELETE" });
    assert.equal(fac.status, 409);
    assert.match((await fac.json()).error, /is also used by Trial B\. Unlink it from that experiment first/);
    assert.deepEqual(calls, [], "nothing was deleted");
    globalThis.fetch = sharedFactorStub(calls, { holders: ["exp-a"] });
    assert.equal((await realFetch(`${base}/api/node?type=factor&id=fac-a`, { method: "DELETE" })).status, 200, "used by its own experiment only: an ordinary delete");
  });
});

test("delete an experiment and everything in it: a factor made elsewhere is let go (stays), one made here that others use stops the run before anything is deleted", async () => {
  await withServer(async (base) => {
    const calls: string[] = [];
    globalThis.fetch = sharedFactorStub(calls, { empty: true });
    const prevB = await (await realFetch(`${base}/api/experiment-delete/preview?id=exp-b`)).json();
    assert.deepEqual([prevB.factors, prevB.unlinked, prevB.blocked], [0, ["Drought"], []], JSON.stringify(prevB));
    const runB = await realFetch(`${base}/api/experiment-delete?id=exp-b&name=${encodeURIComponent("Trial B")}`, { method: "DELETE" });
    assert.equal(runB.status, 200, await runB.clone().text());
    const last = (await runB.text()).trim().split("\n").map((l) => JSON.parse(l)).at(-1);
    assert.equal(last.result.unlinked, 1);
    assert.equal(last.result.factors, 0);
    assert.ok(!calls.some((c) => c.startsWith("DELETE /core/experiments/factors")), "the shared factor is never deleted");
    assert.deepEqual(calls.slice(-2), ["PUT /core/experiments []", "DELETE /core/experiments/exp-b"]);

    calls.length = 0;
    const prevA = await (await realFetch(`${base}/api/experiment-delete/preview?id=exp-a`)).json();
    assert.deepEqual(prevA.blocked, [{ name: "Drought", usedBy: ["Trial B"] }]);
    const runA = await realFetch(`${base}/api/experiment-delete?id=exp-a&name=${encodeURIComponent("Trial A")}`, { method: "DELETE" });
    assert.equal(runA.status, 409);
    assert.match((await runA.json()).error, /Drought \(also used by Trial B\) was made in this experiment and other experiments use it/);
    assert.deepEqual(calls, [], "refused before anything was written");
  });
});

// ---- levels of a shared factor: a level belongs to every experiment that holds its factor ----
const OTHER = { uri: "https://phis.pheno.no/id/experiment/other", name: "Other" };
const inOther = [{ experiment: OTHER.uri, experiment_name: "Other" }];

test("link object + level of a shared factor: an object in the experiment the factor was LINKED into gets the level there", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    globalThis.fetch = levelLinkStub([], puts, { "so-1": inOther }, [], [OTHER]);
    const res = await linkPost(base, [{ type: "scientific_object", id: "so-1" }, { type: "factor_level", id: `${FAC}.2` }]);
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.needsExperiment, undefined, "the factor is held by Other, so the object belongs there: no question");
    assert.equal(puts.length, 1);
    assert.equal(puts[0].experiment, OTHER.uri, "written in the object's copy in Other, not in the experiment that made the factor");
    assert.deepEqual(puts[0].relations.map((r: any) => r.value), [`${FAC}.2`]);
  });
});

test("link object + level of a shared factor: an object in several holders is asked which, and only the picked ones are written; one in none is offered every holder", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    const both = [{ experiment: facDto.experiment, experiment_name: "PBar1x4" }, ...inOther];
    globalThis.fetch = levelLinkStub([], puts, { "so-1": both, "so-2": [{ experiment: "https://phis.pheno.no/id/experiment/elsewhere", experiment_name: "Elsewhere" }] }, [], [OTHER]);
    const items = [{ type: "scientific_object", id: "so-1" }, { type: "factor_level", id: `${FAC}.2` }];
    const ask = await (await linkPost(base, items)).json();
    assert.equal(ask.needsExperiment.what, "factor level");
    assert.deepEqual(ask.needsExperiment.experiments.map((e: any) => [e.label, e.objects]), [["PBar1x4", 1], ["Other", 1]]);
    assert.equal(puts.length, 0, "nothing is written before the choice");

    const picked = await realFetch(`${base}/api/link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items, experiments: [OTHER.uri] }) });
    assert.equal(picked.status, 200, await picked.clone().text());
    assert.deepEqual(puts.map((p) => p.experiment), [OTHER.uri], "only the picked experiment's copy");

    puts.length = 0;
    const none = await (await linkPost(base, [{ type: "scientific_object", id: "so-2" }, { type: "factor_level", id: `${FAC}.2` }])).json();
    assert.deepEqual(none.needsExperiment.placeOptions.map((o: any) => o.label), ["PBar1x4", "Other"], "the object can be added to either holder");
    assert.equal(puts.length, 0);
  });
});

test("a level's page lists every experiment holding its factor and the objects that have it in any of them", async () => {
  await withServer(async (base) => {
    const stub = factorStub([]);
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes(`/core/experiments/factors/levels/${encodeURIComponent(`${FAC}.2`)}`)) return jsonResponse(200, { result: { uri: `${FAC}.2`, name: "2" } });
      if (url.includes(`/core/experiments/factors/${encodeURIComponent(FAC)}/experiments`)) return jsonResponse(200, { result: [{ uri: facDto.experiment, name: "PBar1x4" }, OTHER] });
      if (url.includes("/core/scientific_objects?") && url.includes("factor_levels=")) {
        return jsonResponse(200, { result: [url.includes(encodeURIComponent(OTHER.uri)) ? { uri: "so-x", name: "In Other" } : { uri: "so-y", name: "In PBar1x4" }] });
      }
      return stub(url, init);
    }) as typeof fetch;
    const d = await (await realFetch(`${base}/api/node-detail?type=factor_level&id=${encodeURIComponent(`${FAC}.2`)}`)).json();
    const group = (label: string) => d.relations.find((r: any) => r.label === label)?.items.map((i: any) => i.label);
    assert.deepEqual(group("Experiments"), ["PBar1x4", "Other"]);
    assert.deepEqual(group("Scientific objects"), ["In PBar1x4", "In Other"]);
  });
});

// ---------- linking a factor into an experiment that already has one of that name: swapped when the levels fit ----------
const EXP = "https://phis.pheno.no/id/experiment/e1";
const NEWF = { uri: "https://phis.pheno.no/id/factor/shared.temp", name: "Temperature", experiment: "https://phis.pheno.no/id/experiment/home", levels: [{ uri: "https://phis.pheno.no/id/factor/shared.temp.15C", name: "15C" }, { uri: "https://phis.pheno.no/id/factor/shared.temp.18C", name: "18C" }, { uri: "https://phis.pheno.no/id/factor/shared.temp.20C", name: "20C" }] };
const OLDF = { uri: "https://phis.pheno.no/id/factor/e1.temp", name: "temperature", experiment: EXP, levels: [{ uri: "https://phis.pheno.no/id/factor/e1.temp.15C", name: "15C" }, { uri: "https://phis.pheno.no/id/factor/e1.temp.18C", name: "18C" }] };
function swapStub(ops: string[], oldFactor: any = OLDF, usedBy: { uri: string; name: string }[] = [{ uri: EXP, name: "E1" }]) {
  const held = new Map<string, string[]>([[OLDF.levels[0].uri, ["so-1", "so-2"]], [OLDF.levels[1].uri, ["so-3"]]]); // plants by level, as PHIS lists them
  return (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = decodeURIComponent(url.replace(/^.*\/rest/, ""));
    if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "t" } });
    if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
    if (method === "DELETE") { ops.push(`DELETE ${path}`); return jsonResponse(200, { result: "ok" }); }
    if (method === "PUT") {
      const b = JSON.parse(String(init!.body));
      ops.push(`PUT ${path}${path.endsWith("scientific_objects") ? ` ${b.uri} ${b.relations.map((r: any) => r.value.split("/").pop()).join("+")}` : path.endsWith("/experiments") ? ` factors=${b.factors.map((f: string) => f.split("/").pop()).join("+")}` : ""}`);
      if (path.endsWith("scientific_objects")) for (const r of b.relations) { const l = held.get(r.value) ?? held.set(r.value, []).get(r.value)!; if (!l.includes(b.uri)) l.push(b.uri); }
      return jsonResponse(200, { result: "ok" });
    }
    if (path.startsWith("/core/scientific_objects?")) { const lvl = decodeURIComponent(path.match(/factor_levels=([^&]+)/)![1]); return jsonResponse(200, { result: (held.get(lvl) ?? []).map((u) => ({ uri: u })) }); }
    if (path.startsWith("/core/scientific_objects/")) return jsonResponse(200, { result: { uri: path.split("/")[3].split("?")[0], name: "p", rdf_type: "vocabulary:Plant", relations: [] } });
    if (path === `/core/experiments/${EXP}/factors`) return jsonResponse(200, { result: [oldFactor] });
    if (path === `/core/experiments/${EXP}`) return jsonResponse(200, { result: { uri: EXP, name: "E1", objective: "x", start_date: "2026-01-01", is_public: true, organisations: [], facilities: [], projects: [], scientific_supervisors: [], technical_supervisors: [], groups: [], factors: [] } });
    if (path === `/core/experiments/factors/${NEWF.uri}`) return jsonResponse(200, { result: NEWF });
    if (path === `/core/experiments/factors/${OLDF.uri}/experiments`) return jsonResponse(200, { result: usedBy });
    throw new Error(`unexpected fetch: ${method} ${path}`);
  }) as typeof fetch;
}
const swapPost = (base: string, confirmReplace?: boolean) => realFetch(`${base}/api/link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: [{ type: "experiment", id: EXP }, { type: "factor", id: NEWF.uri }], ...(confirmReplace ? { confirmReplace } : {}) }) });

test("link factor into an experiment that has one of that name: asks first (nothing written), then every plant takes the same-named level of the new factor and the old factor is deleted", async () => {
  await withServer(async (base) => {
    const ops: string[] = [];
    globalThis.fetch = swapStub(ops);
    const ask = await (await swapPost(base)).json();
    assert.equal(ask.needsReplace[0].old.name, "temperature");
    assert.equal(ask.needsReplace[0].plants, 3);
    assert.deepEqual(ask.needsReplace[0].levels, [["15C", "15C"], ["18C", "18C"]]);
    assert.deepEqual(ops, [], "nothing is written before the yes");
    const res = await swapPost(base, true);
    assert.equal(res.status, 200, await res.clone().text());
    const done = await res.json();
    assert.deepEqual(done.replaced, [{ experiment: "E1", old: "temperature", plants: 3 }]);
    assert.equal(ops[0], "PUT /core/experiments factors=shared.temp", "the new factor is linked first");
    assert.deepEqual(ops.filter((o) => o.includes("scientific_objects")).map((o) => o.split(" ").slice(2).join(" ").replace(/https:\/\/phis\.pheno\.no\/id\/factor\//g, "")).sort(), ["so-1 shared.temp.15C", "so-2 shared.temp.15C", "so-3 shared.temp.18C"].sort());
    assert.equal(ops.at(-1), `DELETE /core/experiments/factors/${OLDF.uri}`, "the old factor goes last, once every plant holds its new level");
  });
});

test("link factor into an experiment that has one of that name: refused with the reason when a level doesn't fit or the old factor is used elsewhere; nothing is written", async () => {
  await withServer(async (base) => {
    const ops: string[] = [];
    globalThis.fetch = swapStub(ops, { ...OLDF, levels: [...OLDF.levels, { uri: "https://phis.pheno.no/id/factor/e1.temp.25C", name: "25C" }] });
    const miss = await swapPost(base, true);
    assert.equal(miss.status, 409);
    assert.match((await miss.json()).error, /already has a factor named temperature.*level 25C isn't in the factor you are linking.*Nothing was changed/);
    globalThis.fetch = swapStub(ops, OLDF, [{ uri: EXP, name: "E1" }, { uri: "https://phis.pheno.no/id/experiment/other", name: "Other trial" }]);
    const shared = await swapPost(base, true);
    assert.equal(shared.status, 409);
    assert.match((await shared.json()).error, /also used by Other trial/);
    assert.deepEqual(ops, []);
  });
});

// ---------- where an object stands, and making a plant at a position ----------
test("scientific object detail: 'Stands in' is the facility of its newest Move with the position text (read-only chip); an object that never moved shows none", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/core/data/count")) return jsonResponse(200, { result: 0 });
      if (url.includes("&parent=")) return jsonResponse(200, { result: [] });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (url.includes("/experiments")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/events?target=so-moved")) return jsonResponse(200, { result: [{ uri: "ev:old", rdf_type_name: "Move" }, { uri: "ev:new", rdf_type_name: "Move" }] });
      if (url.includes("/core/events?target=")) return jsonResponse(200, { result: [] });
      if (url.includes("/core/events/moves/ev%3Aold")) return jsonResponse(200, { result: { uri: "ev:old", end: "2025-01-01T10:00:00Z", location: { to: "fac-old", text: "somewhere" } } });
      if (url.includes("/core/events/moves/ev%3Anew")) return jsonResponse(200, { result: { uri: "ev:new", end: "2025-03-25T10:00:00Z", location: { to: "fac-1", text: "Block 1, column 3" } } });
      if (url.includes("/core/facilities/fac-1")) return jsonResponse(200, { result: { uri: "fac-1", name: "HOLT_PT_G" } });
      if (url.includes("/core/scientific_objects/so-")) return jsonResponse(200, { result: { uri: "so", name: "B1-C3", relations: [] } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const stands = async (id: string) => (await (await realFetch(`${base}/api/node-detail?type=scientific_object&id=${id}`)).json()).relations.find((r: any) => r.label === "Stands in");
    const moved = await stands("so-moved");
    assert.deepEqual(moved.items.map((i: any) => [i.id, i.type, i.label]), [["fac-1", "facility", "HOLT_PT_G · Block 1, column 3"]], "the newest move, not the older one");
    assert.equal(moved.field, undefined, "read-only: no Unlink");
    assert.equal(await stands("so-still"), undefined);
  });
});

test("POST /api/make-plant: a new Plant in ONE experiment, part of the position there and nothing else (the position keeps its data); refuses a plant, a taken name and missing input", async () => {
  await withServer(async (base) => {
    const posts: any[] = [];
    let type = "http://www.opensilex.org/vocabulary/oeso#SubPlot";
    let taken = false;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: { phis: "https://phis.pheno.no/" } });
      if (method === "POST") { posts.push(JSON.parse(String(init!.body))); return jsonResponse(201, { result: "so-new" }); }
      if (url.includes("/core/scientific_objects/pos-1?experiment=exp-1")) return jsonResponse(200, { result: { uri: "pos-1", name: "B1-C1", rdf_type: type, relations: [{ property: "vocabulary:hasGermplasm", value: "g:bean" }] } });
      if (url.includes("/core/scientific_objects?experiment=exp-1&name=")) return jsonResponse(200, { result: taken ? [{ uri: "x", name: "plant 7" }] : [] });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const make = (body: object) => realFetch(`${base}/api/make-plant`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const ok = await make({ position: "pos-1", experiment: "exp-1", name: "  Plant 7 " });
    assert.equal(ok.status, 200);
    assert.deepEqual((await ok.json()).plant, { id: "so-new", type: "scientific_object", label: "Plant 7" });
    assert.deepEqual(posts, [{ name: "Plant 7", rdf_type: "vocabulary:Plant", experiment: "exp-1", relations: [{ property: "vocabulary:isPartOf", value: "pos-1", inverse: false }] }], "only its place in the hierarchy; germplasm, levels and values stay on the position");
    taken = true;
    const clash = await make({ position: "pos-1", experiment: "exp-1", name: "Plant 7" });
    assert.equal(clash.status, 400);
    assert.match((await clash.json()).error, /already a scientific object named "Plant 7" in this experiment/);
    taken = false; type = "http://www.opensilex.org/vocabulary/oeso#Plant";
    const plant = await make({ position: "pos-1", experiment: "exp-1", name: "Plant 8" });
    assert.equal(plant.status, 400);
    assert.match((await plant.json()).error, /B1-C1 is a plant already/);
    assert.equal((await make({ position: "pos-1", experiment: "exp-1", name: " " })).status, 400);
    assert.equal(posts.length, 1, "nothing else was written");
  });
});

test("a device measures variables: linked from a selection (it goes into the device's own relations, the rest of the record and its other relations kept), counted when already there, listed and removed by Unlink selection; the device page and the variable page both list it", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    const devices: Record<string, any> = {
      "dev-1": { uri: "dev-1", name: "Cam A", rdf_type: "vocabulary:RGBCamera", brand: "Nikon", relations: [{ property: "vocabulary:hasLens", value: "dev-lens", inverse: false }] },
      "dev-2": { uri: "dev-2", name: "Cam B", rdf_type: "vocabulary:RGBCamera", relations: [{ property: "vocabulary:measures", value: "var-1", inverse: false }] },
    };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const path = url.replace(/^.*\/rest/, "");
      const method = init?.method ?? "GET";
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (method === "PUT") { const b = JSON.parse(String(init?.body)); puts.push(b); devices[b.uri] = { ...devices[b.uri], ...b }; return jsonResponse(200, { result: "ok" }); }
      let m: RegExpMatchArray | null;
      if (path.startsWith("/core/devices?")) return jsonResponse(200, { result: Object.values(devices) });
      if ((m = path.match(/^\/core\/devices\/(.+)$/))) return jsonResponse(200, { result: devices[decodeURIComponent(m[1])] });
      if (path.startsWith("/core/variables?")) return jsonResponse(200, { result: [{ uri: "var-1", name: "Height" }, { uri: "var-2", name: "Area" }] });
      if ((m = path.match(/^\/core\/variables\/(.+)$/))) return jsonResponse(200, { result: { uri: decodeURIComponent(m[1]), name: decodeURIComponent(m[1]) === "var-1" ? "Height" : "Area" } });
      if (path.startsWith("/core/variables_group")) return jsonResponse(200, { result: [] });
      if (path.startsWith("/core/data/count")) return jsonResponse(200, { result: 0 });
      if (path.startsWith("/core/events") || path.startsWith("/core/annotations")) return jsonResponse(200, { result: [] });
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;
    const post = (p: string, body: unknown) => realFetch(`${base}${p}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const dev = (id: string) => ({ type: "device", id }), vr = (id: string) => ({ type: "variable", id });

    const set = await post("/api/link", { items: [dev("dev-1"), dev("dev-2"), vr("var-1")] });
    assert.deepEqual(await set.json(), { ok: true, linkedPairs: 1, alreadyLinked: 1 }, "dev-2 already measures it");
    assert.equal(puts.length, 1);
    assert.deepEqual(puts[0].relations, [{ property: "vocabulary:hasLens", value: "dev-lens", inverse: false }, { property: "vocabulary:measures", value: "var-1", inverse: false }], "added beside the lens");
    assert.equal(puts[0].brand, "Nikon", "the rest of the record goes back");

    const device = await (await realFetch(`${base}/api/node-detail?type=device&id=dev-1`)).json();
    assert.deepEqual(device.relations.find((r: any) => r.label === "Measures"), { label: "Measures", field: "measures", items: [{ id: "var-1", type: "variable", label: "Height" }] });
    const variable = await (await realFetch(`${base}/api/node-detail?type=variable&id=var-1`)).json();
    assert.deepEqual(variable.relations.find((r: any) => r.label === "Measured by").items.map((i: any) => i.label), ["Cam A", "Cam B"]);

    puts.length = 0;
    const preview = await (await post("/api/unlink", { items: [dev("dev-1"), vr("var-1")] })).json();
    assert.deepEqual(preview.links, ["Cam A — variable: Height"]);
    assert.equal(puts.length, 0, "the preview writes nothing");
    assert.equal((await post("/api/unlink", { items: [dev("dev-1"), vr("var-1")], confirm: true })).status, 200);
    assert.deepEqual(puts[0].relations, [{ property: "vocabulary:hasLens", value: "dev-lens", inverse: false }], "only the measures relation goes");
    assert.deepEqual((await (await post("/api/unlink", { items: [dev("dev-1"), vr("var-2")] })).json()).links, [], "a variable it does not measure is not listed");
  });
});

test("the parts of a variable (entity, characteristic, method, unit, entity of interest) can be made, renamed and deleted; PHIS keeps one a variable is made with, and that is said first", async () => {
  await withServer(async (base) => {
    const puts: any[] = [], posts: any[] = [], deletes: string[] = [];
    let used = 2;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const path = decodeURIComponent(url.replace(/^.*\/rest/, ""));
      const method = init?.method ?? "GET";
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (method === "PUT") { puts.push({ path, ...JSON.parse(String(init?.body)) }); return jsonResponse(200, { result: "ok" }); }
      if (method === "POST") { posts.push({ path, ...JSON.parse(String(init?.body)) }); return jsonResponse(201, { result: "https://x/id/new" }); }
      if (method === "DELETE") { deletes.push(path); return jsonResponse(200, { result: "ok" }); }
      if (path.startsWith("/core/variables?")) return jsonResponse(200, { result: [], metadata: { pagination: { totalCount: used } } });
      if (path.startsWith("/core/entities_of_interest/eoi-1")) return jsonResponse(200, { result: { uri: "eoi-1", name: "Chamber", description: "d" } });
      if (path.startsWith("/core/entities/ent-1")) return jsonResponse(200, { result: { uri: "ent-1", name: "Plant", description: "the plant", publisher: { uri: "acc" } } });
      if (path.startsWith("/core/entities?") || path.startsWith("/core/units?") || path.startsWith("/core/entities_of_interest?")) return jsonResponse(200, { result: [] });
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;
    const send = (method: string, p: string, body?: unknown) => realFetch(`${base}${p}`, { method, headers: { "Content-Type": "application/json", "X-Graph-Explorer": "1" }, ...(body ? { body: JSON.stringify(body) } : {}) });

    const detail = await (await realFetch(`${base}/api/node-detail?type=entity&id=ent-1`)).json();
    assert.deepEqual(detail.actions, ["rename", "delete"], "an entity is renamed and deleted, not linked from here");
    assert.match(detail.deleteBlocked, /used by 2 variables/, "said before the delete is tried");
    assert.equal((await send("DELETE", "/api/node?type=entity&id=ent-1")).status >= 400, true, "and refused");
    assert.deepEqual(deletes, []);

    used = 0;
    assert.equal((await send("DELETE", "/api/node?type=entity&id=ent-1")).status, 200);
    assert.deepEqual(deletes, ["/core/entities/ent-1"]);

    const renamed = await send("PUT", "/api/node", { type: "entity", id: "ent-1", name: " Leaf " });
    assert.equal(renamed.status, 200, await renamed.clone().text());
    assert.equal(puts[0].path, "/core/entities");
    assert.deepEqual([puts[0].uri, puts[0].name, puts[0].description], ["ent-1", "Leaf", "the plant"], "the description goes back with the new name");

    const made = await send("POST", "/api/create", { type: "unit", name: "Gram", links: [], fields: { symbol: "g" } });
    assert.equal(made.status, 201, await made.clone().text());
    assert.deepEqual([posts[0].path, posts[0].name, posts[0].symbol], ["/core/units", "Gram", "g"]);

    const eoi = await (await realFetch(`${base}/api/node-detail?type=entity_of_interest&id=eoi-1`)).json();
    assert.equal(eoi.uri, "eoi-1");
    assert.equal((await (await realFetch(`${base}/api/entities-of-interest`)).json()).length, 0, "its own list");
  });
});

test("a camera and its lens: two devices are linked (the lens is read from the types, either order), counted when already linked, refused when neither or both are lenses, and removed by Unlink selection", async () => {
  await withServer(async (base) => {
    const puts: any[] = [];
    const devices: Record<string, any> = {
      "cam-1": { uri: "cam-1", name: "Z6III", rdf_type: "vocabulary:RGBCamera", brand: "Nikon", relations: [{ property: "vocabulary:measures", value: "var-1", inverse: false }] },
      "lens-1": { uri: "lens-1", name: "24-120", rdf_type: "vocabulary:Lens", relations: [] },
      "lens-2": { uri: "lens-2", name: "50mm", rdf_type: "vocabulary:Lens", relations: [] },
      "cam-2": { uri: "cam-2", name: "Z8", rdf_type: "vocabulary:RGBCamera", relations: [] },
    };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const path = url.replace(/^.*\/rest/, "");
      const method = init?.method ?? "GET";
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (method === "PUT") { const b = JSON.parse(String(init?.body)); puts.push(b); devices[b.uri] = { ...devices[b.uri], ...b }; return jsonResponse(200, { result: "ok" }); }
      const m = path.match(/^\/core\/devices\/(.+)$/);
      if (m) return jsonResponse(200, { result: devices[decodeURIComponent(m[1])] });
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;
    const post = (p: string, body: unknown) => realFetch(`${base}${p}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Graph-Explorer": "1" }, body: JSON.stringify(body) });
    const dev = (id: string) => ({ type: "device", id });

    const first = await post("/api/link", { items: [dev("lens-1"), dev("cam-1")] }); // the lens listed first: still the camera that gets it
    assert.deepEqual(await first.json(), { ok: true, linkedPairs: 1, alreadyLinked: 0 });
    assert.equal(puts[0].uri, "cam-1");
    assert.deepEqual(puts[0].relations, [{ property: "vocabulary:measures", value: "var-1", inverse: false }, { property: "vocabulary:hasLens", value: "lens-1", inverse: false }], "beside what it already measures");

    puts.length = 0;
    assert.deepEqual(await (await post("/api/link", { items: [dev("cam-1"), dev("lens-1")] })).json(), { ok: true, linkedPairs: 0, alreadyLinked: 1 });
    assert.equal(puts.length, 0);
    assert.match((await (await post("/api/link", { items: [dev("cam-1"), dev("cam-2")] })).json()).error, /Neither is a lens/);
    assert.match((await (await post("/api/link", { items: [dev("lens-1"), dev("lens-2")] })).json()).error, /Both are lenses/);
    assert.equal((await post("/api/link", { items: [dev("cam-1"), dev("lens-1"), dev("lens-2")] })).status, 400);

    const preview = await (await post("/api/unlink", { items: [dev("lens-1"), dev("cam-1")] })).json();
    assert.deepEqual(preview.links, ["Z6III — lens: 24-120"]);
    assert.equal((await post("/api/unlink", { items: [dev("lens-1"), dev("cam-1")], confirm: true })).status, 200);
    assert.deepEqual(puts[0].relations, [{ property: "vocabulary:measures", value: "var-1", inverse: false }], "only the lens goes");
    assert.deepEqual((await (await post("/api/unlink", { items: [dev("lens-2"), dev("cam-1")] })).json()).links, []);
  });
});

test("a document (an imported dataset) has a read-only page: what it is, its date and format", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      if (url.includes("/core/documents/doc-1/description")) return jsonResponse(200, { result: { uri: "doc-1", rdf_type_name: "imported dataset", title: "imported_data_1bae", date: "Fri Oct 30 12:21:54 UTC 2026", format: "zip", description: null } });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const d = await (await realFetch(`${base}/api/node-detail?type=document&id=doc-1`)).json();
    assert.deepEqual(d.actions, [], "read-only");
    assert.deepEqual(d.facts, [{ label: "Type", value: "imported dataset" }, { label: "Title", value: "imported_data_1bae" }, { label: "Date", value: "Fri Oct 30 12:21:54 UTC 2026" }, { label: "Format", value: "zip" }]);
  });
});

test("data file page: facts, and links to its object, experiment and provenance; a target that is the experiment is not repeated", async () => {
  await withServer(async (base) => {
    const description = (id: string) => id === "f-1"
      ? { uri: "f-1", rdf_type: "vocabulary:Datafile", date: "2026-01-08T11:52:29.000Z", target: "so-block_2", filename: "2_20260108T115229.ply",
          provenance: { uri: "prov-raw", experiments: ["exp-1"] }, metadata: { kind: "original", scan: "2_20260108T115229", scanned: "so-block_2", sha256: "abc" } }
      : { uri: "f-2", rdf_type: "vocabulary:Datafile", date: "2026-02-02T09:00:00.000Z", target: "exp-1", filename: "harvest.xlsx",
          provenance: { uri: "prov-other", experiments: ["exp-1"] }, metadata: null };
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = decodeURIComponent(url.slice(url.indexOf("/rest") + 5));
      const file = /^\/core\/datafiles\/(f-\d)\/description$/.exec(path);
      if (file) return jsonResponse(200, { result: description(file[1]) });
      if (path.startsWith("/core/provenances?")) return jsonResponse(200, { result: [{ uri: "prov-raw", name: "PlantEye_RawScans" }] });
      if (path === "/core/provenances/prov-raw") return jsonResponse(200, { result: { uri: "prov-raw", name: "PlantEye_RawScans" } });
      if (path === "/core/provenances/prov-other") return jsonResponse(200, { result: { uri: "prov-other", name: "Harvest" } });
      if (path === "/core/experiments/exp-1") return jsonResponse(200, { result: { uri: "exp-1", name: "Exp one" } });
      if (path === "/core/scientific_objects/so-block_2") return jsonResponse(200, { result: { uri: "so-block_2", name: "Block 2" } });
      if (path === "/core/scientific_objects/exp-1") return jsonResponse(404, { result: { title: "not found" } });
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;
    const ids = (d: { relations: { label: string; items: { id: string; label: string }[] }[] }) => Object.fromEntries(d.relations.map((g) => [g.label, g.items.map((it) => `${it.id} ${it.label}`)]));
    const a = await (await realFetch(`${base}/api/node-detail?type=data_file&id=f-1`)).json();
    assert.deepEqual(a.actions, [], "read-only");
    assert.deepEqual(a.facts, [{ label: "Date", value: "2026-01-08 11:52" }, { label: "Kind", value: "raw file (.ply)" }, { label: "Stored by", value: "the portal" }, { label: "sha256", value: "abc" }]);
    assert.deepEqual(ids(a), { About: ["so-block_2 Block 2"], Experiment: ["exp-1 Exp one"], Provenance: ["prov-raw PlantEye_RawScans"] });
    assert.deepEqual(a.extra, { filename: "2_20260108T115229.ply", date: "2026-01-08T11:52:29.000Z", target: "so-block_2", experiment: "exp-1", image: false, byPortal: true }, "what the page needs for its buttons");
    const b = await (await realFetch(`${base}/api/node-detail?type=data_file&id=f-2`)).json();
    assert.deepEqual(b.facts, [{ label: "Date", value: "2026-02-02 09:00" }, { label: "Kind", value: "file (.xlsx)" }, { label: "Stored by", value: "uploaded in PHIS" }]);
    assert.deepEqual(ids(b), { Experiment: ["exp-1 Exp one"], Provenance: ["prov-other Harvest"] }, "the experiment target is not an About");
  });
});

test("browse data files: one row per experiment with files, then Not in an experiment; an experiment's rows are its files but the scan copies, naming the object", async () => {
  await withServer(async (base) => {
    const f = (uri: string, filename: string, target: string, experiments: string[]) => ({ uri, filename, target, date: "2026-01-01T00:00:00Z", provenance: { uri: "p", experiments } });
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = decodeURIComponent(url.slice(url.indexOf("/rest") + 5));
      if (path.startsWith("/core/experiments?")) return jsonResponse(200, { result: [{ uri: "exp-2", name: "Exp two" }, { uri: "exp-1", name: "Exp one" }] });
      if (path.startsWith("/core/datafiles/count?")) return jsonResponse(200, { result: path.includes("exp-1") ? 2 : 0 });
      if (path.startsWith("/core/scientific_objects?experiment=exp-1")) return jsonResponse(200, { result: [{ uri: "so-1", name: "B1" }] });
      if (path.startsWith("/core/provenances?")) return jsonResponse(200, { result: [{ uri: "prov-raw", name: "PlantEye_RawScans" }] });
      if (path.startsWith("/core/datafiles?experiments=exp-1")) return jsonResponse(200, { result: [f("f-2", "b.xlsx", "exp-1", ["exp-1"]), f("f-1", "a.ply", "so-1", ["exp-1"]),
        { ...f("s-1", "1_a.view", "so-1", ["exp-1"]), provenance: { uri: "prov-raw", experiments: ["exp-1"] }, metadata: { kind: "view", scan: "1_a", scanned: "so-1" } },
        { ...f("ph-1", "c.jpg", "so-1", ["exp-1"]), provenance: { uri: "prov-raw", experiments: ["exp-1"] }, metadata: { kind: "photo" } }] });
      if (path.startsWith("/core/datafiles?")) return jsonResponse(200, { result: [f("f-1", "a.ply", "so-1", ["exp-1"]), f("f-3", "loose.pdf", "x", [])] });
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;
    assert.deepEqual(await (await realFetch(`${base}/api/datafiles`)).json(), [
      { id: "cat-datafiles/exp-1", type: "category", label: "Exp one", hint: "2 files" },
      { id: "cat-datafiles/none", type: "category", label: "Not in an experiment", hint: "files with no experiment" },
    ]);
    const rows = await (await realFetch(`${base}/api/datafiles?experiment=exp-1`)).json();
    assert.deepEqual(rows, [{ id: "f-1", type: "data_file", label: "a.ply · B1" }, { id: "f-2", type: "data_file", label: "b.xlsx" }, { id: "ph-1", type: "data_file", label: "c.jpg · B1" }],
      "the scan copy is in the grid, not here; a photo stays");
    assert.deepEqual(await (await realFetch(`${base}/api/datafiles?experiment=none`)).json(), [{ id: "f-3", type: "data_file", label: "loose.pdf" }]);
  });
});

test("other files: portal scans, photos and prepared originals are left out; a native file stays", async () => {
  await withServer(async (base) => {
    const f = (uri: string, filename: string, target: string, date: string, prov: string, metadata: Record<string, string> | null = null) =>
      ({ uri, filename, target, date, provenance: { uri: prov, experiments: ["exp-1"] }, metadata });
    const files = [
      f("p-orig", "1_a.ply", "so-b", "2026-01-01T10:00:00Z", "prov-raw", { kind: "original", scan: "1_a", scanned: "so-b" }),
      f("p-view", "1_a.view", "so-1", "2026-01-01T10:00:00Z", "prov-raw", { kind: "view", scan: "1_a", scanned: "so-b" }),
      f("p-photo", "x.jpg", "so-1", "2026-01-02T10:00:00Z", "prov-raw", { kind: "photo" }),
      f("n-ply", "2_b.ply", "so-b", "2026-01-03T10:00:00Z", "prov-other"),
      f("n-view", "2_b.view", "so-1", "2026-01-03T10:00:00Z", "prov-raw", { kind: "view", scan: "2_b", scanned: "so-b", original: "n-ply" }),
      f("n-jpg", "side.JPG", "so-1", "2026-01-04T10:00:00Z", "prov-other"),
      f("n-xlsx", "harvest.xlsx", "exp-1", "2026-01-05T10:00:00Z", "prov-other"),
    ];
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = decodeURIComponent(url.slice(url.indexOf("/rest") + 5));
      if (path.startsWith("/core/provenances?")) return jsonResponse(200, { result: [{ uri: "prov-raw", name: "PlantEye_RawScans" }] });
      if (path.startsWith("/core/scientific_objects?experiment=exp-1")) return jsonResponse(200, { result: [{ uri: "so-1", name: "B1-C1" }, { uri: "so-b", name: "Block 1" }] });
      if (path.startsWith("/core/datafiles?experiments=exp-1")) return jsonResponse(200, { result: files });
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;
    const all = await (await realFetch(`${base}/api/files?experiment=exp-1`)).json();
    assert.deepEqual(all.files, [
      { id: "n-xlsx", name: "harvest.xlsx", date: "2026-01-05T10:00:00Z", target: "exp-1", targetName: "", image: false },
      { id: "n-jpg", name: "side.JPG", date: "2026-01-04T10:00:00Z", target: "so-1", targetName: "B1-C1", image: true },
    ], "newest first; the prepared .ply is shown by 3D scans, so it is not here");
    const one = await (await realFetch(`${base}/api/files?experiment=exp-1&target=so-1`)).json();
    assert.deepEqual(one.files.map((x: { id: string }) => x.id), ["n-jpg"]);
    const block = await (await realFetch(`${base}/api/files?experiment=exp-1&target=so-b`)).json();
    assert.deepEqual(block.files, [], "the block's prepared .ply is marked by copies on its plants, so it is left out here too");
  });
});

test("scans: an upload becomes a PHIS data file on its target, a repeat is skipped, a changed original is refused, delete removes only that scan", async () => {
  await withServer(async (base) => {
    const { createHash } = await import("node:crypto");
    const stored: Record<string, unknown>[] = [];
    const deletes: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = url.slice(url.indexOf("/rest") + 5);
      if (init?.method === "DELETE") { deletes.push(decodeURIComponent(path)); return jsonResponse(200, { result: "ok" }); }
      if (path.startsWith("/core/provenances?")) return jsonResponse(200, { result: [{ uri: "prov-raw", name: "PlantEye_RawScans" }] });
      if (path === "/core/datafiles" && init?.method === "POST") {
        const form = init.body as FormData;
        const d = JSON.parse(String(form.get("description")));
        stored.push({ ...d, uri: "file-" + (stored.length + 1), filename: (form.get("file") as File).name });
        return jsonResponse(201, { result: ["file-" + stored.length] });
      }
      if (path.startsWith("/core/datafiles?")) return jsonResponse(200, { result: stored });
      throw new Error("unexpected fetch: " + path);
    }) as typeof fetch;
    const body = "ply data";
    const sha256 = createHash("sha256").update(body).digest("hex");
    const send = (scan: string, extra = "&kind=original&sha256=" + sha256) =>
      realFetch(base + "/api/scans/file?instrument=hortcontrol&experiment=exp-1&target=so-b&scanned=so-b&date=2026-01-02T03:04:05Z&scan=" + scan + extra, { method: "POST", body });

    assert.equal((await send("1_20260102T030405", "&kind=original&sha256=0000")).status, 400);
    assert.equal(stored.length, 0, "a changed file is not stored");
    assert.equal((await send("1_20260102T030405")).status, 201);
    const { uri, ...first } = stored[0];
    assert.deepEqual(first, {
      rdf_type: "vocabulary:Datafile", date: "2026-01-02T03:04:05Z", target: "so-b",
      provenance: { uri: "prov-raw", experiments: ["exp-1"] },
      metadata: { kind: "original", scan: "1_20260102T030405", scanned: "so-b", sha256 }, filename: "1_20260102T030405.ply",
    });
    assert.deepEqual(await (await send("1_20260102T030405")).json(), { skipped: true });
    await send("1_20260102T030405", "&kind=top");
    await send("2_20260102T030405");
    assert.equal(stored[1].rdf_type, "vocabulary:Image");

    const gone = await realFetch(base + "/api/scans?experiment=exp-1&scanned=so-b&scan=1_20260102T030405", { method: "DELETE" });
    assert.deepEqual(await gone.json(), { deleted: 2 });
    assert.deepEqual(deletes, ["/core/datafiles/file-1", "/core/datafiles/file-2"]);
  });
});

test("scans from a native original: copies point at it, the scan shows it as its original, prepared says so, delete leaves it", async () => {
  await withServer(async (base) => {
    const native = { uri: "nat-1", filename: "2_20260108T115229_full.ply", date: "2026-01-08T11:52:29Z", target: "so-b", provenance: { uri: "prov-other", experiments: ["exp-1"] }, metadata: null };
    const stored: Record<string, unknown>[] = [];
    const deletes: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = decodeURIComponent(url.slice(url.indexOf("/rest") + 5));
      if (init?.method === "DELETE") { deletes.push(path); return jsonResponse(200, { result: "ok" }); }
      if (path.startsWith("/core/provenances?")) return jsonResponse(200, { result: [{ uri: "prov-raw", name: "PlantEye_RawScans" }] });
      if (path === "/core/datafiles/nat-1/description") return jsonResponse(200, { result: native });
      if (path === "/core/datafiles" && init?.method === "POST") {
        const form = init.body as FormData;
        stored.push({ ...JSON.parse(String(form.get("description"))), uri: "c-" + (stored.length + 1), filename: (form.get("file") as File).name });
        return jsonResponse(201, { result: ["c-" + stored.length] });
      }
      if (path.startsWith("/core/datafiles?")) return jsonResponse(200, { result: [native, ...stored].filter((f) => !path.includes("provenances=prov-raw") || (f as { provenance: { uri: string } }).provenance.uri === "prov-raw") });
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;
    const send = (target: string, kind: string) => realFetch(`${base}/api/scans/file?instrument=hortcontrol&experiment=exp-1&scanned=so-b&date=2026-01-08T11:52:29Z&scan=2_20260108T115229&original=nat-1&target=${target}&kind=${kind}`, { method: "POST", body: "x" });
    assert.deepEqual(await (await realFetch(`${base}/api/scans/prepared?file=nat-1`)).json(), { prepared: false });
    for (const [t, k] of [["so-1", "view"], ["so-1", "top"]]) assert.equal((await send(t, k)).status, 201);
    assert.deepEqual(stored[0].metadata, { kind: "view", scan: "2_20260108T115229", scanned: "so-b", original: "nat-1" });
    const { scans } = await (await realFetch(`${base}/api/scans?object=so-1&experiment=exp-1`)).json();
    assert.equal(scans.length, 1);
    assert.equal(scans[0].original, "nat-1", "Download the original gets the native file");
    assert.deepEqual(await (await realFetch(`${base}/api/scans/prepared?file=nat-1`)).json(), { prepared: true, experiment: "exp-1", scanned: "so-b", scan: "2_20260108T115229", object: "so-1" });
    const gone = await (await realFetch(`${base}/api/scans?experiment=exp-1&scanned=so-b&scan=2_20260108T115229`, { method: "DELETE" })).json();
    assert.equal(gone.deleted, 2);
    assert.ok(!deletes.some((d) => d.includes("nat-1")), "the native original is never deleted");
  });
});

test("scans grid: one entry per scan with the scanned object's name, its factor levels, and each plant's top-down picture and 3D view, plants in name order", async () => {
  await withServer(async (base) => {
    const file = (uri: string, kind: string, scan: string, target: string, date: string, scanned = "so-b") => ({ uri, filename: uri, date, target, provenance: { uri: "prov-raw", experiments: ["exp-1"] }, metadata: { kind, scan, scanned } });
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = decodeURIComponent(url.slice(url.indexOf("/rest") + 5));
      if (path.startsWith("/core/provenances?")) return jsonResponse(200, { result: [{ uri: "prov-raw", name: "PlantEye_RawScans" }] });
      if (path === "/core/experiments/exp-1/factors") return jsonResponse(200, { result: [{ uri: "f-t", name: "Treatment", levels: [{ uri: "l-15", name: "15C" }, { uri: "l-20", name: "20C" }] }] });
      if (path === "/core/experiments/exp-1") return jsonResponse(200, { result: { uri: "exp-1", factors: [] } });
      if (path.includes("factor_levels=l-15")) return jsonResponse(200, { result: [{ uri: "so-1" }, { uri: "so-2" }, { uri: "so-3" }] });
      if (path.includes("factor_levels=l-20")) return jsonResponse(200, { result: [{ uri: "so-4" }] });
      if (path.startsWith("/core/scientific_objects?experiment=exp-1")) return jsonResponse(200, { result: [{ uri: "so-b", name: "Block 1" }, { uri: "so-c", name: "Block 2" }, { uri: "so-1", name: "B1-C10" }, { uri: "so-2", name: "B1-C2" }, { uri: "so-3", name: "B2-C1" }, { uri: "so-4", name: "B2-C2" }] });
      if (path.startsWith("/core/datafiles?experiments=exp-2")) return jsonResponse(200, { result: [] });
      if (path.startsWith("/core/datafiles?")) return jsonResponse(200, { result: [
        file("1_a.ply", "original", "1_a", "so-b", "2026-01-01T10:00:05Z"), file("1_a-1.view", "view", "1_a", "so-1", "2026-01-01T10:00:00Z"),
        file("1_a-1.png", "top", "1_a", "so-1", "2026-01-01T10:00:00Z"), file("1_a-2.png", "top", "1_a", "so-2", "2026-01-01T10:00:00Z"),
        file("1_b-3.png", "top", "1_b", "so-3", "2026-01-01T11:00:00Z", "so-c"), file("1_b-4.png", "top", "1_b", "so-4", "2026-01-01T11:00:00Z", "so-c"),
        { ...file("x.jpg", "photo", "p", "so-1", "2026-01-03T10:00:00Z") },
      ] });
      throw new Error("unexpected fetch: " + path);
    }) as typeof fetch;
    const res = await realFetch(base + "/api/scans/grid?experiment=exp-1");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { scans: [
      { scan: "1_a", scanned: "so-b", name: "Block 1", date: "2026-01-01T10:00:00Z", levels: { Treatment: "15C" }, tops: [{ plant: "so-2", name: "B1-C2", id: "1_a-2.png" }, { plant: "so-1", name: "B1-C10", id: "1_a-1.png", view: "1_a-1.view" }] },
      { scan: "1_b", scanned: "so-c", name: "Block 2", date: "2026-01-01T11:00:00Z", levels: { Treatment: "mixed" }, tops: [{ plant: "so-3", name: "B2-C1", id: "1_b-3.png" }, { plant: "so-4", name: "B2-C2", id: "1_b-4.png" }] },
    ] }, "the photo is not a scan; the earliest file dates the scan; a block takes its plants' level, or mixed");
    assert.deepEqual(await (await realFetch(base + "/api/scans/grid?experiment=exp-2")).json(), { scans: [] }, "no scans: the objects are not read");
  });
});

test("experiment delete with data files: refused before any write without their own yes; with it they go first", async () => {
  await withServer(async (base) => {
    const deletes: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = decodeURIComponent(url.slice(url.indexOf("/rest") + 5));
      if (init?.method === "DELETE") { deletes.push(path); return jsonResponse(200, { result: "ok" }); }
      if (path.startsWith("/core/data/count")) return jsonResponse(200, { result: 0 });
      if (path.startsWith("/core/datafiles?")) return jsonResponse(200, { result: [{ uri: "file-1", metadata: { kind: "original" } }, { uri: "file-2" }] });
      if (path === "/core/experiments/exp-f") return jsonResponse(200, { result: { uri: "exp-f", name: "Trial F", factors: [] } });
      return jsonResponse(200, { result: [] });
    }) as typeof fetch;
    const prev = await (await realFetch(base + "/api/experiment-delete/preview?id=exp-f")).json();
    assert.deepEqual([prev.files, prev.scans], [2, 1]);
    const refused = await realFetch(base + "/api/experiment-delete?id=exp-f&name=Trial%20F", { method: "DELETE" });
    assert.equal(refused.status, 409);
    assert.match((await refused.json()).error, /2 data files \(1 raw scan\)/);
    assert.deepEqual(deletes, []);
    await (await realFetch(base + "/api/experiment-delete?id=exp-f&name=Trial%20F&files=1", { method: "DELETE" })).text();
    assert.deepEqual(deletes, ["/core/datafiles/file-1", "/core/datafiles/file-2", "/core/experiments/exp-f"]);
  });
});

test("experiment delete: an object that still has parts when its turn comes (a Plot holding SubPlots) is tried again after them", async () => {
  await withServer(async (base) => {
    const gone: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = decodeURIComponent(url.slice(url.indexOf("/rest") + 5));
      if (init?.method === "DELETE") {
        if (path.startsWith("/core/scientific_objects/so-block") && !gone.some((p) => p.includes("so-sub"))) return jsonResponse(400, { result: { message: "object has child" } });
        gone.push(path);
        return jsonResponse(200, { result: "ok" });
      }
      if (path.startsWith("/core/data/count")) return jsonResponse(200, { result: 0 });
      if (path.startsWith("/core/scientific_objects?experiment=exp-p")) return jsonResponse(200, { result: [{ uri: "so-block", name: "Block 1", rdf_type_name: "plot" }, { uri: "so-sub", name: "B1-C1", rdf_type_name: "subplot" }] });
      if (path === "/core/experiments/exp-p") return jsonResponse(200, { result: { uri: "exp-p", name: "Trial P", factors: [] } });
      return jsonResponse(200, { result: [] });
    }) as typeof fetch;
    const text = await (await realFetch(base + "/api/experiment-delete?id=exp-p&name=Trial%20P", { method: "DELETE" })).text();
    assert.match(text, /"result"/, text);
    assert.equal(gone.at(-1), "/core/experiments/exp-p");
    assert.ok(gone.some((p) => p.startsWith("/core/scientific_objects/so-block")));
  });
});

test("a scan's extent seen from above (for the growth strip's one scale): its 3D copy's larger side across, read once, only for an account that can see the file", async () => {
  await withServer(async (base) => {
    let reads = 0;
    const view = Buffer.alloc(3 * 16);
    [[-10, 0, 0], [30, 5, 7], [0, -20, 3]].forEach((p, i) => p.forEach((x, j) => view.writeFloatLE(x, i * 16 + j * 4)));
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = decodeURIComponent(url.slice(url.indexOf("/rest") + 5));
      if (path === "/core/datafiles/v-1/description") return jsonResponse(200, { result: { uri: "v-1", filename: "a.view" } });
      if (path === "/core/datafiles/v-2/description") return jsonResponse(403, { result: {}, metadata: { status: [{ message: "no" }] } });
      if (path === "/core/datafiles/v-1") { reads++; return new Response(view, { status: 200 }); }
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;
    assert.deepEqual(await (await realFetch(`${base}/api/scans/extent?id=v-1`)).json(), { extent: 40 }, "x from -10 to 30 (y spans 25)");
    assert.deepEqual(await (await realFetch(`${base}/api/scans/extent?id=v-1`)).json(), { extent: 40 });
    assert.equal(reads, 1, "the file is read once");
    assert.notEqual((await realFetch(`${base}/api/scans/extent?id=v-2`)).status, 200, "a file this account can't see gives nothing");
  });
});

test("raw scans as one zip: picked pictures give their scan's original and that plant's picture, a picked block every plant's; asked for by POST, fetched once by GET under the same account; past the cap the rest is listed, not sent", async () => {
  await withServer(async (base) => {
    const file = (uri: string, kind: string, scan: string, target: string, filename: string) => ({ uri, filename, date: `2026-01-0${scan[0]}T10:00:00Z`, target, provenance: { uri: "prov-raw", experiments: ["exp-1"] }, metadata: { kind, scan, scanned: "so-b1" } });
    const files = [
      file("o1", "original", "1_a", "so-b1", "1_a_full.ply"), file("t1-1", "top", "1_a", "so-1", "1_a.png"), file("t1-2", "top", "1_a", "so-2", "1_a.png"), file("v1-1", "view", "1_a", "so-1", "1_a.view"),
      file("o2", "original", "2_a", "so-b1", "2_a_full.ply"), file("t2-1", "top", "2_a", "so-1", "2_a.png"), file("t2-2", "top", "2_a", "so-2", "2_a.png"),
    ];
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = decodeURIComponent(url.slice(url.indexOf("/rest") + 5));
      if (path.startsWith("/core/provenances?")) return jsonResponse(200, { result: [{ uri: "prov-raw", name: "PlantEye_RawScans" }] });
      if (path.startsWith("/core/datafiles?")) return jsonResponse(200, { result: files });
      if (path.startsWith("/core/scientific_objects?")) return jsonResponse(200, { result: [{ uri: "so-b1", name: "Block 1" }, { uri: "so-1", name: "B1-C1" }, { uri: "so-2", name: "B1-C2" }] });
      if (path.startsWith("/core/experiments/exp-1")) return jsonResponse(200, { result: { uri: "exp-1", name: "test 6" } });
      const m = path.match(/^\/core\/datafiles\/([^/?]+)$/);
      if (m) return new Response(Buffer.from(`bytes of ${m[1]}`), { status: 200 });
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;
    const ask = async (body: unknown) => (await (await realFetch(`${base}/api/scans/zip`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json()).id as string;
    const id = await ask({ experiment: "exp-1", scans: [{ scan: "2_a", scanned: "so-b1", plants: ["so-2"] }, { scan: "1_a", scanned: "so-b1", plants: null }] });
    const res = await realFetch(`${base}/api/scans/zip/${id}`);
    assert.equal(res.headers.get("content-type"), "application/zip");
    assert.match(res.headers.get("content-disposition")!, /attachment; filename="test_6 scans\.zip"/);
    const zip = Buffer.from(await res.arrayBuffer());
    const names: string[] = [];
    for (let p = zip.indexOf("PK\x01\x02"); p >= 0; p = zip.indexOf("PK\x01\x02", p + 4)) names.push(zip.toString("utf8", p + 46, p + 46 + zip.readUInt16LE(p + 28)));
    assert.deepEqual(names, [
      "Block 1/2026-01-01 1_a/1_a_full.ply", "Block 1/2026-01-01 1_a/B1-C1.png", "Block 1/2026-01-01 1_a/B1-C2.png",
      "Block 1/2026-01-02 2_a/2_a_full.ply", "Block 1/2026-01-02 2_a/B1-C2.png",
    ], "by object and date, oldest first; the 3D viewing copies are the portal's and stay out");
    assert.equal((await realFetch(`${base}/api/scans/zip/${id}`)).status, 404, "a download is fetched once");
    process.env.SCAN_ZIP_CAP = "30";
    const capped = Buffer.from(await (await realFetch(`${base}/api/scans/zip/${await ask({ experiment: "exp-1", scans: [{ scan: "1_a", scanned: "so-b1", plants: null }] })}`)).arrayBuffer());
    delete process.env.SCAN_ZIP_CAP;
    assert.match(capped.toString("latin1"), /NOT-INCLUDED\.txt/);
    assert.match(capped.toString("latin1"), /Block 1\/2026-01-01 1_a\/B1-C2\.png/, "the list names what was left out");
  });
});

test("the scans zip keeps to its limits: at most 2,000 scans asked, one download at a time per account, files past the zip format's count listed instead of sent", async () => {
  await withServer(async (base) => {
    const file = (uri: string, kind: string, target: string) => ({ uri, filename: uri + ".bin", date: "2026-01-01T10:00:00Z", target, provenance: { uri: "prov-raw", experiments: ["exp-1"] }, metadata: { kind, scan: "1_a", scanned: "so-b1" } });
    const files = [file("o1", "original", "so-b1"), file("t1", "top", "so-1"), file("t2", "top", "so-2")];
    let release: () => void = () => {};
    const held = new Promise<void>((r) => { release = r; });
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = decodeURIComponent(url.slice(url.indexOf("/rest") + 5));
      if (path.startsWith("/core/provenances?")) return jsonResponse(200, { result: [{ uri: "prov-raw", name: "PlantEye_RawScans" }] });
      if (path.startsWith("/core/datafiles?")) return jsonResponse(200, { result: files });
      if (path.startsWith("/core/scientific_objects?")) return jsonResponse(200, { result: [{ uri: "so-b1", name: "Block 1" }, { uri: "so-1", name: "B1-C1" }, { uri: "so-2", name: "B1-C2" }] });
      if (path.startsWith("/core/experiments/")) return jsonResponse(200, { result: { name: "x" } });
      if (path === "/core/datafiles/o1") { await held; return new Response(Buffer.from("o1"), { status: 200 }); }
      if (/^\/core\/datafiles\/t\d$/.test(path)) return new Response(Buffer.from("t"), { status: 200 });
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;
    const ask = (scans: unknown[]) => realFetch(`${base}/api/scans/zip`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ experiment: "exp-1", scans }) });
    const one = { scan: "1_a", scanned: "so-b1", plants: null };
    assert.equal((await ask(Array.from({ length: 2001 }, () => one))).status, 400, "too many scans in one ask");
    const first = (await (await ask([one])).json()).id, second = (await (await ask([one])).json()).id;
    const running = realFetch(`${base}/api/scans/zip/${first}`); // held on its first file
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await realFetch(`${base}/api/scans/zip/${second}`)).status, 429, "one download at a time per account");
    release();
    await (await running).arrayBuffer();
    process.env.SCAN_ZIP_MAX_FILES = "2";
    const capped = Buffer.from(await (await realFetch(`${base}/api/scans/zip/${(await (await ask([one])).json()).id}`)).arrayBuffer());
    delete process.env.SCAN_ZIP_MAX_FILES;
    assert.match(capped.toString("latin1"), /NOT-INCLUDED\.txt[\s\S]*Block 1\/2026-01-01 1_a\/B1-C2\.png/, "the file past the count is listed");
  });
});

test("removing a scan for some plants only takes those plants' copies (the view and picture); the scanner's original and the other plants' stay", async () => {
  await withServer(async (base) => {
    const f = (uri: string, kind: string, target: string, ext: string) => ({ uri, filename: `1_a.${ext}`, date: "2026-01-01T10:00:00Z", target, provenance: { uri: "prov-raw", experiments: ["exp-1"] }, metadata: { kind, scan: "1_a", scanned: "so-b1" } });
    const files = [f("o1", "original", "so-b1", "ply"), f("v1", "view", "so-1", "view"), f("t1", "top", "so-1", "png"), f("v2", "view", "so-2", "view"), f("t2", "top", "so-2", "png")];
    const deletes: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = decodeURIComponent(url.slice(url.indexOf("/rest") + 5));
      if (init?.method === "DELETE") { deletes.push(path); return jsonResponse(200, { result: "ok" }); }
      if (path.startsWith("/core/provenances?")) return jsonResponse(200, { result: [{ uri: "prov-raw", name: "PlantEye_RawScans" }] });
      if (path.startsWith("/core/datafiles?")) return jsonResponse(200, { result: files });
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;
    const res = await realFetch(`${base}/api/scans?experiment=exp-1&scanned=so-b1&scan=1_a&plants=so-2`, { method: "DELETE" });
    assert.deepEqual(await res.json(), { deleted: 2 });
    assert.deepEqual(deletes, ["/core/datafiles/v2", "/core/datafiles/t2"]);
  });
});

test("the zip takes picked files too (any data file, by its name, under Files/), with or without scans", async () => {
  await withServer(async (base) => {
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = decodeURIComponent(url.slice(url.indexOf("/rest") + 5));
      if (path === "/core/datafiles/f-1/description") return jsonResponse(200, { result: { uri: "f-1", filename: "notes.xlsx" } });
      if (path === "/core/datafiles/f-2/description") return jsonResponse(200, { result: { uri: "f-2", filename: "notes.xlsx" } });
      if (path === "/core/datafiles/f-1" || path === "/core/datafiles/f-2") return new Response(Buffer.from("x"), { status: 200 });
      if (path.startsWith("/core/experiments/")) return jsonResponse(200, { result: { name: "exp" } });
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;
    const { id } = await (await realFetch(`${base}/api/scans/zip`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ experiment: "exp-1", scans: [], files: ["f-1", "f-2"] }) })).json();
    const zip = Buffer.from(await (await realFetch(`${base}/api/scans/zip/${id}`)).arrayBuffer());
    const names: string[] = [];
    for (let p = zip.indexOf("PK\x01\x02"); p >= 0; p = zip.indexOf("PK\x01\x02", p + 4)) names.push(zip.toString("utf8", p + 46, p + 46 + zip.readUInt16LE(p + 28)));
    assert.deepEqual(names, ["Files/notes.xlsx", "Files/notes (2).xlsx"], "two files of one name both kept");
  });
});

test("a Browse list reads every page PHIS has, not only the first 500", async () => {
  await withServer(async (base) => {
    const asked: string[] = [];
    globalThis.fetch = (async (url: string) => {
      if (url.includes("/security/authenticate")) return jsonResponse(200, { result: { token: "tok" } });
      if (url.includes("/ontology/name_space")) return jsonResponse(200, { result: {} });
      const path = decodeURIComponent(url.slice(url.indexOf("/rest") + 5));
      if (path.startsWith("/core/devices?")) {
        asked.push(path);
        const page = Number(new URLSearchParams(path.split("?")[1]).get("page") ?? 0);
        const n = page === 0 || page === 1 ? 500 : page === 2 ? 20 : 0;
        return jsonResponse(200, { result: Array.from({ length: n }, (_, i) => ({ uri: `d-${page}-${i}`, name: `Device ${page * 500 + i}` })), metadata: { pagination: { totalCount: 1020 } } });
      }
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;
    const rows = await (await realFetch(`${base}/api/devices`)).json();
    assert.equal(rows.length, 1020);
    assert.equal(asked.length, 3, "page by page until a short one");
  });
});
