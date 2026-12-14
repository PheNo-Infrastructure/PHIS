import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import type { RouteHandler } from "./http.ts";
import { handleStatic } from "./routes/static.ts";
import { handleList } from "./routes/list.ts";
import { handleOpen } from "./routes/open.ts";
import { handleCreate } from "./routes/create.ts";
import { handleNodeDetail, handleNodeBoxes, handleNodeMutation } from "./routes/node.ts";
import { handleLink } from "./routes/link.ts";
import { handleParent } from "./routes/parent.ts";
import { handleMakePlant } from "./routes/make-plant.ts";
import { handleUnlink } from "./routes/unlink.ts";
import { handleImport } from "./routes/import.ts";
import { handleElsewhere } from "./routes/elsewhere.ts";
import { handleExperimentDelete } from "./routes/experiment-delete.ts";
import { handleProvenanceValues } from "./routes/provenance-values.ts";
import { handleImports } from "./routes/imports.ts";
import { handleScans } from "./routes/scans.ts";
import { handleFiles } from "./routes/files.ts";
import { handleSearch } from "./routes/search.ts";
import { handleMeasurements } from "./routes/measurements.ts";
import { handleExperimentOverview } from "./routes/experiment-overview.ts";
import { handleExperimentDistribution } from "./routes/experiment-distribution.ts";
import { handleExperimentEffect } from "./effect.ts";
import { handleProfileRights } from "./routes/profile-rights.ts";
import { handleGraph, dropGraphCache } from "./routes/graph.ts";
import { forgetRemembered } from "./import/gate.ts";

import { API_HOST, OpenSilexError } from "./opensilex.ts";
import { serviceMode, cookieToken, checkToken, runAs, currentSession } from "./session.ts";

export { _resetAuthCacheForTests } from "./opensilex.ts";
export const WRITE_HEADER = "x-graph-explorer"; // node lowercases header names

// One handler per route group, tried in order — each returns true once it has written a
// response. Adding a new route group (e.g. a future import endpoint) means adding one entry
// here and one new file under routes/, not growing this list into an if/else chain.
const routeHandlers: RouteHandler[] = [
  handleStatic,
  handleFiles,
  handleList,
  handleOpen,
  handleSearch,
  handleMeasurements,
  handleExperimentOverview,
  handleExperimentDistribution,
  handleExperimentEffect,
  handleProfileRights,
  handleGraph,
  handleCreate,
  handleNodeDetail,
  handleNodeBoxes,
  handleNodeMutation,
  handleLink,
  handleParent,
  handleMakePlant,
  handleUnlink,
  handleImport,
  handleElsewhere,
  handleExperimentDelete,
  handleProvenanceValues,
  handleImports,
  handleScans,
];

// Exported for tests. Every branch is wrapped so a failure anywhere (a bad
// OpenSILEX response, a missing file, a network error) always produces a
// clean HTTP response instead of an unhandled rejection that kills the process.
export async function handleRequest(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  // No CORS headers: the page comes from this same server, and "Access-Control-Allow-Origin: *" let
  // any website read the API's answers (locally there's no login in front of it).
  // The sub-path the shared ingress serves the app under (e.g. "/portal" on phis.pheno.no). It is
  // stripped before routing, so every route below stays written as if served at "/". Unset locally.
  // The bare sub-path redirects to its slash form first: the page's relative "api/..." calls only
  // resolve under "/portal/", and its script would otherwise fire them before any client redirect.
  const basePath = process.env.BASE_PATH ?? "";
  if (basePath && req.url === basePath) {
    res.writeHead(301, { Location: `${basePath}/` });
    res.end();
    return;
  }
  if (basePath && req.url?.startsWith(basePath)) req.url = req.url.slice(basePath.length) || "/";
  const { pathname, searchParams } = new URL(req.url ?? "/", "http://internal");

  // Every change must carry WRITE_HEADER, which the page adds. A browser only sends a custom header
  // to another site's server after a preflight this server never answers, so another site can't
  // make a logged-in browser change PHIS (CSRF) — whatever the method or body type.
  if (pathname.startsWith("/api/") && req.method !== "GET" && req.method !== "HEAD" && req.headers[WRITE_HEADER] !== "1") {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Changes are only accepted from the Graph Explorer page itself." }));
    return;
  }

  // Which OpenSILEX this server acts on, so the page can say so (the host name only, never the account).
  if (pathname === "/api/instance" && req.method === "GET") {
    let host = "";
    try { host = new URL(process.env.PHIS_HOST ?? "").hostname; } catch { /* unset or not a URL: no name */ }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ host, test: /test/i.test(host) || process.env.PHIS_INSTANCE === "test" }));
    return;
  }

  const route = async () => {
    if (pathname === "/api/whoami" && req.method === "GET") {
      const s = currentSession();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(s ? { service: false, noRights: !s.rights, account: s.account, name: s.name, email: s.email, expires: s.expires } : { service: true }));
      return;
    }
    // Any change may alter the graph: its cached picture is dropped before and after the change.
    if (pathname.startsWith("/api/") && req.method !== "GET" && req.method !== "HEAD") {
      dropGraphCache(); res.on("finish", dropGraphCache);
      if (pathname !== "/api/import/plan" && pathname !== "/api/import/inspect") forgetRemembered(); // a write (the plan and inspect only read): what a review remembered of PHIS may be out of date
    }
    for (const handler of routeHandlers) {
      if (await handler(req, res, { pathname, searchParams })) return;
    }
    res.writeHead(404);
    res.end();
  };

  try {
    if (!pathname.startsWith("/api/") || serviceMode()) return await route();
    // The login gate: PHIS accepts the cookie's token before any route runs, so also before anything cached is served.
    // X-Sign-In tells the page nothing was done yet, so it can safely ask again after signing in.
    const token = cookieToken(req.headers.cookie);
    const session = token ? await checkToken(token, API_HOST) : null;
    if (!session) {
      res.writeHead(401, { "Content-Type": "application/json", "X-Sign-In": "1" });
      res.end(JSON.stringify({ error: "Sign in to PHIS to use the portal." }));
      return;
    }
    // PHIS's server lets any signed-in account read; its pages hide everything from one whose profile gives no rights.
    // The portal does the same, here, before anything is read.
    if (!session.rights && pathname !== "/api/whoami") {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Your PHIS account has no rights yet." }));
      return;
    }
    await runAs(session, route);
  } catch (err) {
    // PHIS's own "no" (signed out meanwhile, or lacking the right) keeps its status; anything else is a 502.
    const refused = !serviceMode() && err instanceof OpenSilexError && (err.status === 401 || err.status === 403); // a refused shared account stays a 502
    res.writeHead(refused ? err.status : 502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: refused ? err.message : String(err) }));
  }
}

const PORT = 4000;
const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const server = createServer(handleRequest);
  server.listen(PORT, () => console.log(`Graph Explorer backend listening on :${PORT}`));
}
