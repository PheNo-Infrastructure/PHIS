# Portal login with the PHIS session

Status: approved 2026-12-07. Plan: ../plans/2026-12-07-portal-login.md

## Why

The portal acts as one fixed PHIS account for everyone. It should act as the person using it, so that
PHIS decides what they can see and change. One sign-in must cover PHIS and the portal. No portal goes
next to production PHIS before this works.

## Goals

- A test portal at `/portal` on the same HTTPS address as the test PHIS, requiring login from its first deploy.
- Every PHIS call is made with the signed-in person's own token.
- Signing out of PHIS signs you out of the portal.

Not goals: production deploy, a longer or self-renewing session, returning to the portal after Feide,
a portal button in the PHIS menu.

Anti-goals: the portal handling passwords; any silent fallback to a shared account; losing unsaved work
in the page when the session ends.

## What PHIS does (checked 2026-12-07 on the test server and in 1.5.9 source)

- The login token is in the `opensilex-token` cookie, path `/`, readable by script. It lasts 45 minutes
  (a constant in PHIS, not a setting).
- PHIS renews its own token on activity but does not write it back to the cookie.
- An open PHIS tab deletes the cookie when its own token runs out.
- Feide login always ends on `/app`.
- The Logout button only clears the cookie in the browser.

## Approaches

| Approach | Trade-off |
|---|---|
| **Pass the PHIS cookie on, per request** (chosen) | Little code, no portal session, logout works; sign in again every 45 minutes |
| Portal keeps and renews its own copy of the token | No 45-minute limit; stays signed in after PHIS logout |
| Own login form in the portal | Portal handles passwords; no Feide |

## Design

**Mode.** Login is the default. The shared-account behaviour runs only with `PHIS_AUTH=service`
(local development, tests, CI). `PHIS_USER` and `PHIS_PASS` are required only in that mode, and the
login deployment does not have them.

**Gate.** Open without login: the static page and `/api/instance`. Every other `/api/` request first
checks the cookie's token with PHIS, before any route runs, and so before any cached answer can be
served. No token or a rejected one gives 401. A 403 after the gate means "you lack the right" and is
passed through as 403 with PHIS's message, not turned into 502.

**Rights.** PHIS's server asks only for a login to read; its pages are what hide things from an account whose profile
gives no rights. The portal refuses such an account everything (403) and says why. Finer, per-area hiding for partly
entitled accounts is later work.

**Token.** `opensilex.ts` takes it from per-request context (`AsyncLocalStorage`), so routes do not
change. In login mode there is no re-authentication and no retry. The token is never logged or stored.

**Caches.** Everything holding PHIS data between requests is keyed by account: `memo` and `sharedCache`
(`node-types.ts`), `cached`, `deviceLinks` and `inflight` (`routes/graph.ts`), `unitSymbols` (two
routes). The namespace prefix table stays shared.

**Page.** On 401 it shows a sign-in panel over the current view without reloading. "Sign in" opens
PHIS in a new tab; the panel closes by itself once the cookie is accepted. The navbar shows who is
signed in. If a different account appears, the page reloads.

**Imports.** An import uses the token it started with. It is refused with "sign in again first" when
less than 15 minutes remain, so it does not stop halfway (15 is a first guess). The message says to log
out and in again in PHIS, since only that gives a new cookie.

**Script injection.** Review every `innerHTML` in `index.html` and `graph.html` for unescaped PHIS
text, and send a content security policy that stops the page connecting anywhere but its own address.
A stricter policy that bans inline script is later work.

**Cross-site requests.** The existing write-header check stays.

**Deployment.** A second deployment of the same image in its own namespace, with an ingress rule for
`/portal` on the test PHIS address, applied by hand. The pipeline updates both deployments. The
existing portal deployment must get `PHIS_AUTH=service` before this code is merged, or it stops working.
Proposal: keep it until the login portal is verified, then remove it.

## Verification

- Tests against the fake PHIS: no cookie, rejected token, 403 pass-through, two accounts not sharing
  cached answers, write header still required.
- On the test server: password and Feide sign-in; expiry and PHIS logout show the panel; an account
  without admin rights sees only its own data and gets a readable refusal. Creating that account is a
  write to the test server and is confirmed first.

## Left to the builder

The PHIS call used as the gate (it must reject expired, logged-out and forged tokens and accept an
account with no rights; probe it first), the panel's look, and manifest layout.

## Later

Session length (patch PHIS, or let the portal renew the same cookie) once real use shows whether 45
minutes is too short.
