import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// The PHIS module (tools/modules/opensilex-portal) builds the address the portal's page reads.
const script = new URL("../../tools/modules/opensilex-portal/jar/front/opensilex-portal.umd.min.js", import.meta.url);

async function click(path: string, uri?: string, cameFromAPage = true) {
  const went: string[] = [];
  const window: any = {};
  new Function("window", "location", await readFile(script, "utf8"))(window, { assign: (u: string) => went.push(u), replace: (u: string) => went.push("replace " + u) });
  const component = window["opensilex-portal"].default.components["opensilex-portal-Open"];
  let stayed: unknown;
  component.beforeRouteEnter({}, { path, params: uri ? { uri } : {}, matched: cameFromAPage ? [{}] : [] }, (v: unknown) => (stayed = v));
  assert.equal(stayed, false, "PHIS stays on the page you were on");
  return went[0];
}

test("PHIS menu entry: an item's page opens that item in the portal, anything else its front", async () => {
  const uri = "http://phis.example/id/experiment/e 1&x";
  assert.equal(await click(`/experiment/data/${encodeURIComponent(uri)}`, uri), `/portal/#browse&type=experiment&open=${encodeURIComponent(uri)}`);
  assert.match(await click("/organization/site/details/s", "phis:s"), /type=site&/);
  assert.match(await click("/scientific-objects/details/o", "phis:o"), /type=scientific_object&/);
  assert.equal(await click("/"), "/portal/");
  assert.equal(await click("/reset-password/abc", "abc"), "/portal/");
  assert.equal(await click("/", undefined, false), "replace /portal/");
});

test("PHIS menu entry: every kind it sends is one the portal links back from", async () => {
  const kinds = [...(await readFile(script, "utf8")).matchAll(/\["[^"]+\/", "([a-z_]+)"\]/g)].map((m) => m[1]);
  const page = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const pages = page.slice(page.indexOf("const PHIS_PAGES"), page.indexOf("};", page.indexOf("const PHIS_PAGES")));
  assert.ok(kinds.length > 10);
  for (const k of kinds) assert.ok(pages.includes(` ${k}: "`), k);
});
