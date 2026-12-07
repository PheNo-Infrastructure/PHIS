import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { readZip } from "../src/import/files.ts";

// The PHIS module (tools/modules/opensilex-portal) builds the address the portal's page reads.
const script = new URL("../../tools/modules/opensilex-portal/jar/front/opensilex-portal.umd.min.js", import.meta.url);

// `other`: where the tab named "portal" already is, if there is one.
async function click(path: string, uri?: string, { cameFromAPage = true, other = null as string | null, blocked = false } = {}) {
  const did: string[] = [];
  const tab = { location: { pathname: other ?? "blank", assign: (u: string) => did.push("tab " + u) }, focus: () => did.push("switch") };
  const window: any = { name: "", open: (url: string, name: string) => { assert.deepEqual([url, name], ["", "portal"]); return blocked ? null : tab; } };
  new Function("window", "location", await readFile(script, "utf8"))(window, { assign: (u: string) => did.push("here " + u), replace: (u: string) => did.push("replace " + u) });
  const component = window["opensilex-portal"].default.components["opensilex-portal-Open"];
  let stayed: unknown;
  component.beforeRouteEnter({}, { path, params: uri ? { uri } : {}, matched: cameFromAPage ? [{}] : [] }, (v: unknown) => (stayed = v));
  assert.equal(stayed, false, "PHIS stays on the page you were on");
  if (cameFromAPage) assert.equal(window.name, "phis", "so the portal can find its way back");
  return did;
}

test("PHIS menu entry: an item's page opens that item in the portal, anything else its front", async () => {
  const uri = "http://phis.example/id/experiment/e 1&x";
  assert.deepEqual(await click(`/experiment/data/${encodeURIComponent(uri)}`, uri), [`tab /portal/#browse&type=experiment&open=${encodeURIComponent(uri)}`, "switch"]);
  assert.match((await click("/organization/site/details/s", "phis:s"))[0], /type=site&/);
  assert.match((await click("/scientific-objects/details/o", "phis:o"))[0], /type=scientific_object&/);
  assert.deepEqual(await click("/"), ["tab /portal/", "switch"]);
  assert.deepEqual(await click("/reset-password/abc", "abc"), ["tab /portal/", "switch"]);
});

test("PHIS menu entry: an open portal is switched to as it was left, unless an item was asked for", async () => {
  assert.deepEqual(await click("/", undefined, { other: "/portal/" }), ["switch"]);
  assert.deepEqual(await click("/device/details/d", "phis:d", { other: "/portal/" }), ["tab /portal/#browse&type=device&open=phis%3Ad", "switch"]);
  assert.deepEqual(await click("/", undefined, { other: "/app/experiments" }), ["tab /portal/", "switch"], "the tab has since left the portal");
  assert.deepEqual(await click("/", undefined, { blocked: true }), ["here /portal/"], "no new tab allowed: go in this one");
  assert.deepEqual(await click("/", undefined, { cameFromAPage: false }), ["replace /portal/"]);
});

test("PHIS menu entry: every kind it sends is one the portal links back from", async () => {
  const kinds = [...(await readFile(script, "utf8")).matchAll(/\["[^"]+\/", "([a-z_]+)"\]/g)].map((m) => m[1]);
  const page = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const pages = page.slice(page.indexOf("const PHIS_PAGES"), page.indexOf("};", page.indexOf("const PHIS_PAGES")));
  assert.ok(kinds.length > 10);
  for (const k of kinds) assert.ok(pages.includes(` ${k}: "`), k);
});

// Flux ships the built jar to production, so it must hold what the sources say (rebuild it with build.sh).
test("PHIS menu entry: the jar for production matches its sources", async () => {
  const root = new URL("../../", import.meta.url);
  const jar = readZip(await readFile(new URL("k8s/opensilex/opensilex-portal.jar", root)));
  const lf = (b: Buffer) => b.toString("utf8").replace(/\r\n/g, "\n");
  for (const path of ["front/opensilex-portal.umd.min.js", "front/opensilex.front.yml", "opensilex-pom.xml", "META-INF/services/org.opensilex.OpenSilexModule"]) {
    const built = jar.get(path) ?? jar.get(path.split("/").pop()!);
    assert.ok(built, `${path} is in the jar`);
    assert.equal(lf(built), lf(await readFile(new URL(`tools/modules/opensilex-portal/jar/${path}`, root))), path);
  }
});
