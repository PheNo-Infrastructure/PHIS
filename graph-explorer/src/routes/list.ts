import { authedGet, authedPost, compactUri, type RawItem } from "../opensilex.ts";
import type { RouteHandler } from "../http.ts";
import { accountItem, germplasmKind, personName } from "../node-types.ts";

const byName = (i: RawItem) => String(i.name ?? i.uri);
// A class tree ({uri, name, children}) as one list, by name.
const flattenClasses = (tree: RawItem[]): RawItem[] => {
  const out: RawItem[] = [];
  const walk = (n: RawItem) => { out.push(n); ((n.children as RawItem[] | undefined) ?? []).forEach(walk); };
  tree.forEach(walk);
  return out.sort((a, b) => String(a.name).localeCompare(String(b.name)));
};

// parent: the one node an item sits under in the category browser (a germplasm's species) —
// the page lists only parentless items at the category level and an opened node's children
// under it. Only for strictly single-parent relations; many-to-many ones stay relation chips.
// kind: what the item is within its type (a germplasm's species/variety/accession).
// rows: reshapes the answer first (a class tree flattened to a list).
// post: the list is a search (POST with an empty filter), as for germplasm groups.
// The classes with no subclasses (Irrigation, Sowing…), without Move, by name.
const leafClasses = (tree: RawItem[]): RawItem[] => {
  const out: RawItem[] = [];
  const walk = (n: RawItem) => { const kids = (n.children as RawItem[] | undefined) ?? []; if (kids.length) kids.forEach(walk); else if (!String(n.uri).endsWith("Move")) out.push(n); };
  tree.forEach(walk);
  return out.sort((a, b) => String(a.name).localeCompare(String(b.name)));
};

export type ListRoute = { url: string; type: string; label: (i: RawItem) => string; parent?: (i: RawItem) => unknown; kind?: (i: RawItem) => string | undefined; scope?: (i: RawItem) => unknown; scopes?: true; rows?: (result: RawItem[]) => RawItem[]; post?: true };

// Every browsable OpenSILEX list wired here. `label` picks whichever field
// that entity type actually uses for a human-readable name — most use
// `name`, but persons, datafiles, events and documents don't.
export const listRoutes: Record<string, ListRoute> = {
  "/api/organizations": { url: "/core/organisations", type: "organization", label: byName },
  "/api/experiments": { url: "/core/experiments?page_size=500", type: "experiment", label: byName },
  "/api/projects": { url: "/core/projects?page_size=500", type: "project", label: byName },
  "/api/facilities": { url: "/core/facilities?page_size=500", type: "facility", label: byName },
  "/api/devices": { url: "/core/devices?page_size=500", type: "device", label: byName },
  "/api/sites": { url: "/core/sites?page_size=500", type: "site", label: byName },
  "/api/persons": { url: "/security/persons?page_size=500", type: "person", label: personName },
  "/api/accounts": { url: "/security/accounts?page_size=500", type: "account", label: (i) => accountItem(i).label },
  "/api/groups": { url: "/security/groups?page_size=500", type: "group", label: byName },
  "/api/profiles": { url: "/security/profiles?page_size=500", type: "profile", label: byName },
  "/api/variable-groups": { url: "/core/variables_group?page_size=500", type: "variable_group", label: byName },
  "/api/germplasm-groups": { url: "/core/germplasm_group/search?page_size=500", type: "germplasm_group", label: byName, post: true },
  // Not a browsable category: the kinds of event a new event can be (create form); moves are made by moving a device.
  "/api/event-types": { url: "/ontology/subclasses_of?parent_type=oeev%3AEvent&ignoreRootClasses=true", type: "rdf_type", label: byName, rows: leafClasses },
  "/api/annotations": { url: "/core/annotations?page_size=500", type: "annotation", label: (i) => { const t = String(i.description ?? "").replace(/\s+/g, " ").trim(); return t ? (t.length > 80 ? `${t.slice(0, 79)}…` : t) : "(empty annotation)"; } },
  // Not a browsable category: the kinds of note (create form).
  "/api/motivations": { url: "/core/annotations/motivations", type: "motivation", label: byName },
  "/api/scientific-objects": { url: "/core/scientific_objects?page_size=500", type: "scientific_object", label: byName, scopes: true },
  "/api/variables": { url: "/core/variables?page_size=500", type: "variable", label: byName },
  // What a variable is made of: read-only lists (each one's page lists the variables made with it).
  "/api/entities": { url: "/core/entities?page_size=500", type: "entity", label: byName },
  "/api/entities-of-interest": { url: "/core/entities_of_interest?page_size=500", type: "entity_of_interest", label: byName },
  "/api/characteristics": { url: "/core/characteristics?page_size=500", type: "characteristic", label: byName },
  "/api/methods": { url: "/core/methods?page_size=500", type: "method", label: byName },
  "/api/units": { url: "/core/units?page_size=500", type: "unit", label: byName },
  "/api/germplasm": { url: "/core/germplasm?page_size=500", type: "germplasm", label: byName, parent: (i) => i.species, kind: (i) => germplasmKind(i.rdf_type) },
  // Not a browsable category: the species a new variety/accession is created under (create form).
  "/api/germplasm-species": { url: "/core/germplasm?rdf_type=vocabulary%3ASpecies&page_size=500", type: "germplasm", label: byName },
  "/api/provenances": { url: "/core/provenances?page_size=500", type: "provenance", label: byName },
  "/api/events": { url: "/core/events?page_size=500", type: "event", label: (i) => String(i.description ?? i.rdf_type_name ?? i.uri) },
  "/api/documents": { url: "/core/documents?pageSize=500", type: "document", label: (i) => String(i.title ?? i.uri) },
  "/api/factors": { url: "/core/experiments/factors?page_size=500", type: "factor", label: byName, scope: (i) => i.experiment },
  // Not a browsable category: the scientific-object classes (Plant, Plot, Sample, ...) that
  // feed the create form's Type dropdown (CREATABLE.scientific_object.fields).
  // Not a browsable category: the device classes (camera, RGB camera, …) for the create form.
  "/api/device-types": { url: "/ontology/subclasses_of?parent_type=vocabulary%3ADevice&ignoreRootClasses=true", type: "rdf_type", label: byName, rows: flattenClasses },
  // Not browsable categories: the parts a new variable is made of (create form).
  "/api/variable-entities": { url: "/core/entities?page_size=1000", type: "entity", label: byName },
  "/api/variable-characteristics": { url: "/core/characteristics?page_size=1000", type: "characteristic", label: byName },
  "/api/variable-methods": { url: "/core/methods?page_size=1000", type: "method", label: byName },
  "/api/variable-units": { url: "/core/units?page_size=1000", type: "unit", label: byName },
  "/api/scientific-object-types": { url: "/core/scientific_objects/used_types", type: "rdf_type", label: byName },
};

// scope: the one experiment a thing belongs to (a factor), so two with the same name can be told apart.
export type Row = { id: string; type: string; label: string; parent?: string; kind?: string; scope?: string | string[] };

// One row per OpenSILEX item — shared by the list and search routes so a browsed row and a
// search hit are the same item (same id form). A germplasm's own uri comes back full
// (https://phis.pheno.no/id/...) while its species field is often prefixed (phis:id/...), same as
// the detail pane's chips — so ids and parents are compacted to one form.
export async function toRows(route: ListRoute, items: RawItem[]): Promise<Row[]> {
  const rows: Row[] = items.map((i) => {
    const kind = route.kind?.(i), scope = route.scope?.(i);
    return { id: String(i.uri), type: route.type, label: route.label(i), ...(kind ? { kind } : {}), ...(typeof scope === "string" && scope ? { scope } : {}) };
  });
  if (!route.parent) return rows;
  return Promise.all(
    items.map(async (i, n) => {
      const p = route.parent!(i);
      return { ...rows[n], id: await compactUri(String(i.uri)), ...(typeof p === "string" && p ? { parent: await compactUri(p) } : {}) };
    })
  );
}

// An object can be in several experiments and the list does not say which, so ask each experiment for its objects (one scan
// each, in turn: a run over 10 experiments took about half a second). object uri -> the experiments' uris.
async function experimentsOfObjects(): Promise<Map<string, string[]>> {
  const experiments = (await allPages("/core/experiments?page_size=500", false)) as RawItem[];
  const of = new Map<string, string[]>();
  for (const e of experiments) {
    const objects = (await authedGet(`/core/scientific_objects?experiment=${encodeURIComponent(String(e.uri))}&page_size=100000`)).result as RawItem[];
    for (const o of objects) of.set(String(o.uri), [...(of.get(String(o.uri)) ?? []), String(e.uri)]);
  }
  return of;
}

// Every page of a paged list (page_size=500 or pageSize=500 in its url), until a short page: Browse shows all PHIS has.
// ponytail: stops at 100,000 rows; past that a Browse list needs reading as it scrolls.
async function allPages(url: string, post: boolean): Promise<unknown> {
  const size = url.match(/[?&](?:page_size|pageSize)=(\d+)/);
  const read = async (u: string) => (post ? ((await authedPost(u, {})) as unknown as { result: unknown }).result : (await authedGet(u)).result);
  if (!size) return read(url);
  const out: unknown[] = [];
  for (let page = 0; out.length < 100_000; page++) {
    const rows = await read(`${url}&page=${page}`);
    if (!Array.isArray(rows)) return page ? out : rows;
    out.push(...rows);
    if (rows.length < Number(size[1])) break;
  }
  return out;
}

export const handleList: RouteHandler = async (req, res, { pathname }) => {
  const route = req.method === "GET" ? listRoutes[pathname] : undefined;
  if (!route) return false;

  const raw = await allPages(route.url, !!route.post);
  const items = route.rows && Array.isArray(raw) ? route.rows(raw) : raw;
  if (!Array.isArray(items)) throw new Error(`OpenSILEX response for ${req.url} did not contain a result list`);
  // Body is fully built BEFORE writeHead so a bad shape here still lands in the catch block
  // below instead of sending a 200 header and then failing mid-response (which would hang
  // the connection open forever — a real bug this ordering fix caught during testing).
  let rows = await toRows(route, items);
  if (route.parent) {
    // A parent not in the list is dropped: the item then shows at the category level instead of
    // being hidden under nothing.
    const known = new Set(rows.map((r) => r.id));
    rows = rows.map(({ parent, ...r }) => (parent && known.has(parent) ? { ...r, parent } : r));
  }
  if (route.scopes) {
    const of = await experimentsOfObjects();
    rows = rows.map((r) => (of.get(r.id)?.length ? { ...r, scope: of.get(r.id)! } : r));
  }
  const payload = JSON.stringify(rows);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(payload);
  return true;
};
