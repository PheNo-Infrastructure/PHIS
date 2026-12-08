import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { RouteHandler } from "../http.ts";

const MOCKUP_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../public/index.html"
);
const ADJACENCY_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../adjacency.js");
const CREATION_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../creation.js");
const CHART_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../chart-math.js");
// Raw files read in the browser: the shared part, each instrument's own reader (instruments/*.raw.js, found like the plugins), the page part.
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_PATHS = [
  "raw/archive.js", "raw/pointcloud.js",
  ...readdirSync(path.join(SRC, "import/instruments")).filter((f) => f.endsWith(".raw.js")).sort().map((f) => `import/instruments/${f}`),
  "raw-ui.js",
].map((f) => path.join(SRC, f));

// Even if some PHIS text slipped through as script, the page could not send anything to another address.
// ponytail: inline script stays allowed (both pages are one inline script); banning it means moving the scripts out.
const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'self'; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'; object-src 'none'",
};

// Serves the mockup page (with adjacency.js/creation.js inlined into it) plus those two files
// standalone, for direct Node/test import. See adjacency.js's own header comment for why they
// exist as plain JS shared verbatim between the browser and the backend.
export const handleStatic: RouteHandler = async (req, res) => {
  if (req.url === "/" && req.method === "GET") {
    const [html, adjacencyJs, creationJs, chartJs, ...scanJs] = await Promise.all([
      readFile(MOCKUP_PATH, "utf8"),
      readFile(ADJACENCY_PATH, "utf8"),
      readFile(CREATION_PATH, "utf8"),
      readFile(CHART_PATH, "utf8"),
      ...SCAN_PATHS.map((p) => readFile(p, "utf8")),
    ]);
    // Both files are real ES modules (for Node/test imports) but this page's script is a
    // plain classic script — stripping the leading `export ` on each declaration line makes
    // the exact same source valid there too, with zero duplication of the actual rule.
    const inlineJs = adjacencyJs.replace(/^export /gm, "") + "\n" + creationJs.replace(/^export /gm, "") + "\n" + chartJs.replace(/^export /gm, "") + "\n" + scanJs.join("\n").replace(/^export /gm, "");
    if (!html.includes("/* ADJACENCY_JS_INJECTED_HERE */")) {
      throw new Error("mockup.html is missing the ADJACENCY_JS_INJECTED_HERE marker");
    }
    const merged = html.replace("/* ADJACENCY_JS_INJECTED_HERE */", () => inlineJs); // a function: "$" in the scripts stays "$"
    res.writeHead(200, PAGE_HEADERS);
    res.end(merged);
    return true;
  }

  const PUBLIC = path.dirname(MOCKUP_PATH);
  if (req.url?.split("?")[0] === "/graph" && req.method === "GET") { // the graph view: its own page, also shown inside Browse (?embed=1)
    res.writeHead(200, PAGE_HEADERS);
    res.end(await readFile(path.join(PUBLIC, "graph.html"), "utf8"));
    return true;
  }

  // The scripts the graph page needs, kept in public/vendor (see its README). Only plain file names of .js files are served.
  const vendor = /^\/vendor\/([a-z0-9.-]+\.js)$/.exec(req.url?.split("?")[0] ?? "");
  if (vendor && req.method === "GET") {
    try {
      const js = await readFile(path.join(PUBLIC, "vendor", vendor[1]), "utf8");
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=3600" });
      res.end(js);
    } catch { res.writeHead(404); res.end(); }
    return true;
  }

  if (req.url === "/signin.js" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
    res.end(await readFile(path.resolve(PUBLIC, "../src/signin.js"), "utf8"));
    return true;
  }

  if (req.url === "/adjacency.js" && req.method === "GET") {
    const js = await readFile(ADJACENCY_PATH, "utf8");
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
    res.end(js);
    return true;
  }

  if (req.url === "/creation.js" && req.method === "GET") {
    const js = await readFile(CREATION_PATH, "utf8");
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
    res.end(js);
    return true;
  }

  return false;
};
