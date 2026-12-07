# Portal Login Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The portal acts as the person signed in to PHIS, and refuses everyone else.

**Architecture:** The server reads the `opensilex-token` cookie, checks it with PHIS before any `/api/` route, and carries it
through the request with `AsyncLocalStorage`, so routes stay unchanged. The page gets one shared script that shows a sign-in
dialog and retries the refused call. A second deployment serves it next to the test PHIS.

**Tech Stack:** Node 22 running TypeScript directly (no build), plain HTML/JS, `node:test`, Playwright, kustomize.

**Spec:** `graph-explorer/docs/superpowers/specs/2026-12-07-portal-login-design.md`

All paths are relative to `graph-explorer/` unless they start with `../`.

## Global Constraints

- No new dependencies.
- Login is the default; the shared account runs only with `PHIS_AUTH=service`.
- The token is never logged or written to disk.
- Page URLs stay relative (`api/...`), except the PHIS link `/app/`.
- Never script a multi-line edit of `public/index.html` with an unbounded slice; check `git diff --stat`.
- Targeted tests while building; the whole suite once before a push. e2e waits with `idle(page)`, never fixed sleeps.
- The repo is public: no account names, passwords or weaknesses of live servers in files or commit messages.

## Review Focus

- PHIS is down or answers 500 during the login check: a 502 "can't reach PHIS", not a sign-in dialog (Task 1).
- An account lacking one right: a readable 403 for that thing, no dialog, the rest works (Task 1).
- Other cookies, or one named like `opensilex-token-x`: only the exact name counts (Task 1).
- Several calls refused at once (a page load after expiry): one dialog, every call retried once (Task 3).
- An import started near expiry: the message says to log out and in again in PHIS, because signing in is not
  offered while the old cookie is still valid (Task 2).

---

### Task 1: The login check and per-request token

**Files:**
- Create: `src/session.ts`, `test/login.test.ts`
- Modify: `src/opensilex.ts:11-63`, `src/index.ts:55-101`, `.env.example`, `../.github/workflows/graph-explorer.yml` (test job `env`)
- Modify, not committed: `.env` (add `PHIS_AUTH=service`)

**Interfaces:**
- Produces, in `src/session.ts`:
  - `serviceMode(): boolean` (reads `process.env.PHIS_AUTH === "service"` on each call)
  - `type Session = { token: string; account: string; email: string; name: string; expires: number }` (from the JWT claims
    `sub`, `email`, `name`, `exp` in seconds)
  - `cookieToken(header: string | undefined): string | null`
  - `checkToken(token: string, apiHost: string): Promise<Session | null>`
  - `runAs<T>(s: Session, fn: () => T): T`, `currentSession(): Session | undefined`
  - `accountKey(key: string): string` returns `` `${currentSession()?.account ?? ""}\n${key}` ``
- Produces: `GET /api/whoami` returns `{ service: true }` or `{ service: false, name, email, expires }`.
- Produces: a refused login is `401`, header `X-Sign-In: 1`, body `{ "error": "Sign in to PHIS to use the portal." }`.

`checkToken`: `GET {apiHost}/vuejs/user_config` with the bearer token. Valid only if `result.userIsAnonymous === false`
(a forged or expired token answers 200 with `true`; a logged-out user answers 403). 401 or 403 returns `null`; any other
failure throws. Remember a **positive** answer for 10 s, keyed by SHA-256 of the token, to spare the small test PHIS.
`account` is trusted only after this check.

- [ ] **Step 1: Write the failing tests** in `test/login.test.ts`

Same `withServer` and `jsonResponse` pattern as `test/backend.test.ts`, with `process.env.PHIS_AUTH` deleted for the test
and restored after. `jwt(sub, secondsLeft = 2700)` builds an unsigned three-part token.

```ts
test("login: no cookie or a rejected token gets 401 and reaches no data", async () => {
  // for headers {}, { cookie: "opensilex-token-x=abc" }, and a token whose user_config says userIsAnonymous: true
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("x-sign-in"), "1");
  assert.ok(phisCalls.every((u) => u.includes("/vuejs/user_config")));
});
test("login: a logged-out user (PHIS 403 on the check) gets 401", ...);
test("login: PHIS down during the check is a 502, not a sign-in request", async () => {
  assert.equal(res.status, 502); assert.equal(res.headers.get("x-sign-in"), null);
});
test("login: each request calls PHIS with its own token, also when two overlap, and never authenticates", async () => {
  assert.deepEqual(organisationCalls.map((c) => c.auth).sort(), [`Bearer ${a}`, `Bearer ${b}`].sort());
  assert.ok(!phisCalls.some((u) => u.includes("/security/authenticate")));
});
test("login: PHIS 403 on a route stays 403 with PHIS's message and no X-Sign-In", ...); // GET /api/organizations
test("login: /api/instance and / need no cookie; /api/whoami names the signed-in person", ...);
test("login: a change still needs the write header", ...); // valid cookie, POST /api/create without it: 403
```

- [ ] **Step 2:** Run `node --experimental-strip-types --env-file=.env --test test/login.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Write `src/session.ts` to the interface above.
- [ ] **Step 4:** In `opensilex.ts`, require `PHIS_USER`/`PHIS_PASS` inside `authenticate()` only. In `authedFetch`, use
  `currentSession().token` when present, with no re-authentication and no retry; the shared-account path runs only if
  `serviceMode()`; with neither, throw `OpenSilexError(401, ...)`. Export `API_HOST`.
- [ ] **Step 5:** In `index.ts`, after the write-header check and `/api/instance`: outside `serviceMode()`, every `/api/`
  request is checked and the handler loop runs inside `runAs`. Add `/api/whoami`. The outer catch passes an
  `OpenSilexError` of status 401 or 403 through with its message; everything else stays 502.
- [ ] **Step 6:** Add `PHIS_AUTH=service` to `.env`, to `.env.example` (with one comment line saying what it switches) and
  to the CI test job's `env`.
- [ ] **Step 7:** Run `test/login.test.ts` and `test/backend.test.ts`. Expected: PASS.
- [ ] **Step 8:** Commit `feat(graph-explorer): act as the signed-in PHIS user`.

### Task 2: Per-account caches and the import time check

**Files:**
- Modify: `src/node-types.ts:659-668,1728-1736`, `src/routes/graph.ts:57-66,80`, `src/routes/measurements.ts:43-44`,
  `src/routes/experiment-overview.ts:18-19`, `src/routes/import.ts` (run branch)
- Test: `test/login.test.ts`

**Interfaces:**
- Consumes: `accountKey`, `currentSession` from Task 1.

- [ ] **Step 1: Write the failing tests**

```ts
test("login: two accounts never share a cached graph", async () => {
  // PHIS stub returns an organisation named after the token that asked
  assert.match(await (await graphAs(a)).text(), /Org of A/);
  assert.doesNotMatch(await (await graphAs(b)).text(), /Org of A/);
});
test("login: an import with under 15 minutes left is refused before anything is written", async () => {
  // POST /api/import/run with jwt("a", 600)
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, "Your PHIS sign-in ends in less than 15 minutes. Log out and in again in PHIS, then import.");
  assert.deepEqual(writes, []);
});
```

- [ ] **Step 2:** Run the file. Expected: the two new tests FAIL.
- [ ] **Step 3:** Wrap the keys of `memo`, `sharedCache` and both `unitSymbols` in `accountKey`. In `graph.ts`, `cached`,
  `deviceLinks` and `inflight` become `Map`s keyed `accountKey("")`; `generation` stays global and `dropGraphCache` clears
  `cached` for everyone. The namespace table and the instrument plugin list stay shared.
- [ ] **Step 4:** In the import `run` branch, before reading the body: if a session exists and
  `expires - Date.now() / 1000 < 15 * 60`, reply 409 with the message above. Not for `plan`.
- [ ] **Step 5:** Run `test/login.test.ts`, `test/backend.test.ts`, `test/import.test.ts`. Expected: PASS.
- [ ] **Step 6:** Commit `feat(graph-explorer): caches per account, no import near sign-in expiry`.

### Task 3: The sign-in dialog

**Files:**
- Create: `src/signin.js`
- Modify: `src/routes/static.ts` (serve `/signin.js`, as `/adjacency.js` is), `public/index.html` (script tag before the
  main script at `:1185`; a `<span id="who">` in `.masthead-right`), `public/graph.html` (script tag before `:61`),
  `Dockerfile` only if `src/` is no longer copied whole
- Test: `test/login.test.ts` (Playwright, set up as in `test/e2e.test.ts`)

**Interfaces:**
- Consumes: `/api/whoami`, the `X-Sign-In` header.
- Produces: `signin.js`, a classic script that wraps `window.fetch`. It must load **before** the page's own fetch wrapper,
  so a retried change still carries `X-Graph-Explorer`.

Behaviour:
- A response with `X-Sign-In: 1` opens one `<dialog id="signin">` (modal, Escape does not close it) with the text
  "Sign in to PHIS to continue. Your work on this page is kept." and a link "Sign in to PHIS" (`/app/`, new tab).
- While open it asks `api/whoami` every 3 s. When accepted: same email as before, close and retry every waiting call once;
  a different email, `location.reload()`. Retrying is safe only because this 401 is sent before any route runs.
- On load and on window focus it asks `api/whoami`; `#who` shows the name; a changed email reloads. In service mode
  `#who` stays empty.

- [ ] **Step 1: Write the failing test**

```ts
test("sign-in dialog: shown once for many refused calls, closes by itself, and the page fills in", async () => {
  // page opens with no cookie
  await page.waitForSelector("#signin[open]");
  assert.equal(await page.locator("#signin").count(), 1);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#signin[open]").count(), 1);
  await context.addCookies([{ name: "opensilex-token", value: a, url: base }]);
  await page.waitForSelector("#signin[open]", { state: "detached" }); // or hidden
  assert.equal(await page.textContent("#who"), "Person A");
  // after clearCookies and a click that loads data: dialog again, and the URL hash is unchanged
});
```

- [ ] **Step 2:** Run the file. Expected: FAIL waiting for `#signin`.
- [ ] **Step 3:** Write `signin.js`, serve it, include it in both pages.
- [ ] **Step 4:** Run `test/login.test.ts`, then `test/e2e.test.ts` (about 2 min). Expected: PASS.
- [ ] **Step 5:** Look at the dialog in a browser screenshot, in the main page and in the embedded graph.
- [ ] **Step 6:** Commit `feat(graph-explorer): sign-in dialog that keeps the page`.

### Task 4: Script injection

**Files:**
- Modify: `src/routes/static.ts` (both HTML responses), `public/index.html`, `public/graph.html` (only where a gap is found)
- Test: `test/login.test.ts`

**Interfaces:**
- Consumes: the existing `escapeHtml` (`public/index.html:2588`).

Header on both pages:

```
default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'self'; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'; object-src 'none'
```

- [ ] **Step 1: Write the failing tests:** the header is present on `/` and `/graph` with `connect-src 'self'`; and a
  browser test where every name, label, description and error message from the API is
  `"><img src=x onerror="window.__xss=1">`, visiting Overview, Import review, Set up, each Browse category, a detail page,
  search and the graph, asserting `window.__xss === undefined` and no `img[src=x]` in the DOM.
- [ ] **Step 2:** Read all `innerHTML` / `insertAdjacentHTML` / `outerHTML` uses in both pages (about 100). List each one
  that interpolates API or file text without `escapeHtml`, and fix it. Uploaded file names and cell values count.
- [ ] **Step 3:** Add the header.
- [ ] **Step 4:** Run `test/login.test.ts` and `test/e2e.test.ts`. Expected: PASS with no console errors (a CSP violation
  shows up there).
- [ ] **Step 5:** Commit `fix(graph-explorer): escape PHIS text and limit where the page can connect`. Report what was found.

### Task 5: Deploy next to the test PHIS and verify

Every step that changes the cluster, the test PHIS or `main` is stated and confirmed first.

**Files:**
- Create: `k8s/login/kustomization.yaml`, `namespace.yaml`, `deployment.yaml`, `service.yaml`, `ingress.yaml`
- Modify: `k8s/deployment.yaml` (add `PHIS_AUTH: service`), `../.github/workflows/graph-explorer.yml` (deploy job),
  `../CLAUDE.md` (Graph Explorer section)

**Interfaces:**
- Consumes: the image built from this branch.

Manifests: copies of `k8s/*.yaml` with namespace `graph-explorer-login`; no `envFrom` secret and no `PHIS_AUTH`;
`PHIS_HOST=http://opensilex.phis-test.svc.cluster.local`, `BASE_PATH=/portal`; image tag `login` until merged; ingress host
`pheno-phis-test.westeurope.cloudapp.azure.com`, path `/portal`, no `tls` section, the same timeout and body-size
annotations. `kustomize` will not read files from the parent folder, hence the copies.

- [ ] **Step 1:** Write the manifests. Check `kubectl kustomize k8s/login` renders and holds no secret reference. Check
  `kubectl get networkpolicy -n phis-test` lets the new namespace in.
- [ ] **Step 2:** Run the whole suite (`npm test`). Commit and push the branch.
- [ ] **Step 3 (confirm):** `kubectl set env deployment/graph-explorer PHIS_AUTH=service -n graph-explorer`. The running
  code ignores it; without it the merged code would lock the open portal.
- [ ] **Step 4 (confirm):** `az acr build -r phisacr -t graph-explorer:login .`, then `kubectl apply -k k8s/login`.
- [ ] **Step 5:** Check from outside: `/portal/` 200, `/portal/api/whoami` 401, `/portal/api/organizations` 401.
- [ ] **Step 6:** With the user: password sign-in, Feide sign-in, PHIS logout brings up the dialog, expiry does too.
- [ ] **Step 7 (confirm):** Create an account without admin rights on the test PHIS. It sees only what it should, and a
  refused action reads sensibly. Note anything that shows empty instead of saying "no access".
- [ ] **Step 8:** Add to the pipeline: `kubectl set image` and `rollout status` for `graph-explorer-login`, the check
  `GET .../portal/api/organizations` = 401, and the matching rollback. Set the manifest's image tag to `latest`.
  Update `CLAUDE.md`.
- [ ] **Step 9 (confirm):** Merge to `main`. Watch the run. Removing the open portal is a separate decision afterwards.
