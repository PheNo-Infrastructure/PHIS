// Importing into an experiment that already exists is a fill (user, 2026-10-05): what the files have
// and PHIS lacks is added — objects, blocks, factors and levels, an object's germplasm, factor levels,
// block and position, measured values — and nothing in PHIS is changed. Where PHIS says something else,
// it's listed in the plan and PHIS is kept. Fewer orphans: an old import gets its blocks and values.
import { authedGet, authedGetOne, authedPost, putScientificObject, compactUri } from "../opensilex.ts";
import { factorsOf } from "../experiment-factors.ts";
import type { TrialData } from "./plugins.ts";
import type { Value } from "./measurements.ts";
import { remembered } from "./gate.ts";

const enc = encodeURIComponent;
const localName = (p: unknown) => String(p).split(/[:#/]/).pop()!;
const AT_ONCE = 8;
type Obj = TrialData["objects"][number];
type Relation = { property: string; value: string };
export type Factor = { uri: string; name: string; experiment: string; levels: { uri: string; name: string; description?: string | null }[] };
// What one existing object lacks, by name — turned into uris when it's written.
export type Fill = { name: string; uri: string; germplasm?: string; levels: [string, string][]; parent?: string };
export type Experiment = Awaited<ReturnType<typeof readExperiment>>;

async function inBatches<T>(items: T[], fn: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += AT_ONCE) await Promise.all(items.slice(i, i + AT_ONCE).map(fn));
}

export async function readExperiment(id: string) {
  const objects = (await authedGet(`/core/scientific_objects?experiment=${enc(id)}&page_size=100000`)).result;
  const factors: Factor[] = await factorsOf(id);
  return { id, objects: new Map(objects.map((o) => [String(o.name), String(o.uri)])), factors };
}

// Each file object already in the experiment, against its copy there: what to add, what disagrees.
export async function compareObjects(objects: Obj[], exp: Experiment, germplasmIds: Map<string, string>) {
  const fills: Fill[] = [];
  const conflicts: string[] = [];
  const objectName = new Map(await Promise.all([...exp.objects].map(async ([n, u]) => [await compactUri(u), n] as const)));
  const levelNames = new Map<string, { factor: string; level: string }>();
  for (const f of exp.factors) for (const l of f.levels) levelNames.set(await compactUri(l.uri), { factor: f.name, level: l.name });
  const germplasmName = async (uri: string) => String((await authedGetOne(`/core/germplasm/${enc(uri)}`)).result.name ?? uri);

  await inBatches(objects.filter((o) => exp.objects.has(o.name)), async (o) => {
    const uri = exp.objects.get(o.name)!;
    const copy = (await authedGetOne(`/core/scientific_objects/${enc(uri)}?experiment=${enc(exp.id)}`)).result;
    const rels = ((Array.isArray(copy.relations) ? copy.relations : []) as Relation[]).map((r) => ({ p: localName(r.property), v: String(r.value) }));
    const of = (p: string) => rels.filter((r) => r.p === p);
    const fill: Fill = { name: o.name, uri, levels: [] };
    const differ = (phis: string, file: string) => conflicts.push(`${o.name}: PHIS has ${phis}, the file ${file}`);

    if (o.germplasm) {
      const g = of("hasGermplasm");
      const want = germplasmIds.get(o.germplasm);
      const wantC = want ? await compactUri(want) : null;
      if (!g.length) fill.germplasm = o.germplasm;
      else if (!wantC || !(await Promise.all(g.map((r) => compactUri(r.v)))).includes(wantC)) differ(await germplasmName(g[0].v), o.germplasm);
    }
    const levelsNow = await Promise.all(of("hasFactorLevel").map(async (r) => levelNames.get(await compactUri(r.v))));
    for (const [factor, level] of Object.entries(o.factors)) {
      const now = levelsNow.find((x) => x?.factor.toLowerCase() === factor.toLowerCase());
      if (!now) fill.levels.push([factor, level]);
      else if (now.level !== level) differ(`${factor} ${now.level}`, `${factor} ${level}`);
    }
    if (o.parent) {
      const p = of("isPartOf");
      if (!p.length) fill.parent = o.parent;
      else {
        const names = await Promise.all(p.map(async (r) => objectName.get(await compactUri(r.v)) ?? r.v));
        if (!names.includes(o.parent)) differ(`it in ${names.join(", ")}`, `in ${o.parent}`);
      }
    }
    if (fill.germplasm || fill.levels.length || fill.parent) fills.push(fill);
  });
  fills.sort((a, b) => a.name.localeCompare(b.name));
  conflicts.sort();
  return { fills, conflicts };
}

// Adds what one object lacks to its copy in the experiment: read fresh, every relation sent back.
export async function writeFill(fill: Fill, expId: string, ids: { germplasm: Map<string, string>; levels: Map<string, string>; objects: Map<string, string> }) {
  const copy = (await authedGetOne(`/core/scientific_objects/${enc(fill.uri)}?experiment=${enc(expId)}`)).result;
  const relations = ((Array.isArray(copy.relations) ? copy.relations : []) as (Relation & { inverse?: boolean })[])
    .map((r) => ({ property: r.property, value: r.value, inverse: Boolean(r.inverse) }));
  const add = (property: string, value: string | undefined) => { if (value) relations.push({ property, value, inverse: false }); };
  if (fill.germplasm) add("vocabulary:hasGermplasm", ids.germplasm.get(fill.germplasm));
  for (const [f, l] of fill.levels) add("vocabulary:hasFactorLevel", ids.levels.get(`${f}|${l}`));
  if (fill.parent) add("vocabulary:isPartOf", ids.objects.get(fill.parent));
  await putScientificObject({ uri: fill.uri, name: copy.name, rdf_type: copy.rdf_type, experiment: expId, relations });
}

// Values PHIS has, keyed like the file's: object|variable|local time. A key can hold several (two sensors at one time);
// each keeps the devices it was written with (compacted), which is how a sensor's value is told apart once its device is known.
export type PhisValue = { value: number; devices: string[] };
const PAGE = 5000;
async function searchValues(query: string, targets: string[], objects: Map<string, string>, variableIds: Map<string, string>, timezone: string) {
  const objectName = new Map(await Promise.all([...objects].map(async ([n, u]) => [await compactUri(u), n] as const)));
  const variableName = new Map(await Promise.all([...variableIds].map(async ([n, u]) => [await compactUri(u), n] as const)));
  const local = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const out = new Map<string, PhisValue[]>();
  for (let page = 0; ; page++) {
    const rows = (await authedPost(`/core/data/search?${query}&page_size=${PAGE}&page=${page}`, targets)).result as unknown as
      { target: string; variable: string; date: string; value: unknown; provenance?: { prov_was_associated_with?: { uri?: string }[] | null } }[];
    for (const r of rows) {
      const o = objectName.get(await compactUri(r.target));
      const v = variableName.get(await compactUri(r.variable));
      // PHIS answers "2025-10-22T13:19:34.000+0200"; Date wants "+02:00".
      const at = local.format(new Date(r.date.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"))).replace(" ", "T");
      const devices = await Promise.all((r.provenance?.prov_was_associated_with ?? []).filter((a) => a?.uri).map((a) => compactUri(a.uri!)));
      const key = `${o}|${v}|${at}`;
      if (o && v) out.set(key, [...(out.get(key) ?? []), { value: Number(r.value), devices }]);
    }
    if (rows.length < PAGE) break;
  }
  return out;
}
// In the experiment.
// Read once for a couple of minutes: every re-plan of the review (a device, a rename) would otherwise page through all of them again.
export const valuesIn = (exp: Experiment, variableIds: Map<string, string>, timezone: string) =>
  remembered(`values|${exp.id}|${timezone}|${[...variableIds].map(([n, u]) => `${n}=${u}`).sort().join(",")}|${exp.objects.size}`,
    () => searchValues(`experiments=${enc(exp.id)}`, [], exp.objects, variableIds, timezone));
// Of these objects (name -> uri), under one provenance, in any experiment.
export const valuesUnder = (provenance: string, objects: Map<string, string>, variableIds: Map<string, string>, timezone: string) =>
  searchValues(`provenances=${enc(provenance)}`, [...objects.values()], objects, variableIds, timezone);

// The file's values against PHIS's: already there (same value), different (PHIS kept), or new. Several file values at one
// key (one per sensor) each take one of PHIS's: an equal one first, then any left over (a difference); none left = new.
// With each sensor's device known (sensor -> compacted device uri), a PHIS value written with one of those devices belongs
// to that sensor only; one carrying none of them (the old JSON writes, an earlier one-sensor import) is matched by value,
// as is everything without devices (the plan before they are chosen). A sensor's own values are taken before unattributed ones.
export function newValues(values: Value[], inPhis: Map<string, PhisValue[]>, sensorDevice?: Map<string, string>) {
  let already = 0;
  const differ: string[] = [];
  const left = new Map([...inPhis].map(([k, list]) => [k, [...list]]));
  const sensorDevices = new Set(sensorDevice?.values());
  const unattributed = (p: PhisValue) => !p.devices.some((d) => sensorDevices.has(d));
  const take = (v: Value, own: boolean, also: (p: PhisValue) => boolean) => {
    const device = sensorDevice?.get(v.metadata?.sensor ?? "");
    if (own && !device) return undefined;
    const list = left.get(`${v.object}|${v.variable}|${v.date}`);
    const i = list?.findIndex((p) => (own ? p.devices.includes(device!) : !device || unattributed(p)) && also(p)) ?? -1;
    return i < 0 ? undefined : list!.splice(i, 1)[0];
  };
  // The sensor's own values first (equal, then different), then unattributed ones in the same order; none left = new.
  let rest = values;
  for (const own of [true, false]) {
    rest = rest.filter((v) => !(take(v, own, (p) => p.value === v.value) && ++already));
    rest = rest.filter((v) => {
      const there = take(v, own, () => true);
      if (there) differ.push(`${v.object}, ${v.variable}, ${v.date.replace("T", " ")}: PHIS has ${there.value}, the file ${v.value}`);
      return !there;
    });
  }
  return { fresh: rest, already, differ };
}
