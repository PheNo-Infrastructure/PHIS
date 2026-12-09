// The shared import engine, step 1: the reviewable plan. Whatever the instrument, its TrialData is
// matched against PHIS by name and summarised as "exists / will be created / needs a choice" —
// nothing is written here.
import { OpenSilexError, authedGet, authedGetOne, authedPost, compactUri, escapeRegex } from "../opensilex.ts";
import { instrumentPlugins, type Files } from "./plugins.ts";
import { applyEdits, namesIn, type Edits, type FactorReuse } from "./edits.ts";
import { chooseFactors } from "./factors.ts";
import { missingTerms } from "./ontology.ts";
import { deviceFacilities, findStanding, withoutPlace } from "./places.ts";
import { resolveVariables } from "./variables.ts";
import { resolveLinks } from "./links.ts";
import { groupSummary, resolveGroups } from "./variable-groups.ts";
import { checkMeasurements, isPerImportProvenance } from "./measurements.ts";
import { compareObjects, newValues, readExperiment, valuesIn, type Experiment } from "./existing.ts";
import { newRawFiles } from "./raw.ts";

const enc = encodeURIComponent;

// PHIS refuses these characters in a factor's name and in a level's name (probed 2026-11-18: "must not contains : -,+,=,<,>,=,?,/,*,&"),
// and only after the experiment and germplasm exist. Said in the review instead, with a name that PHIS accepts.
const NOT_ALLOWED = /[-+=<>?/*&]/;
export const NOT_ALLOWED_LIST = "- + = < > ? / * &";
const fixName = (n: string) => n.replace(/[-+=<>?/*&]+/g, "_");
export type InvalidName = { kind: "factor" | "level"; name: string; factor: string; suggestion: string };
// Only what would be created: a reused or existing factor keeps its own name, and only its new levels count.
export function invalidFactorNames(factors: { name: string; levels: string[]; exists?: boolean; reuse?: unknown; newLevels?: string[] }[]): InvalidName[] {
  const out: InvalidName[] = [];
  for (const f of factors) {
    if (!f.exists && !f.reuse && NOT_ALLOWED.test(f.name)) out.push({ kind: "factor", name: f.name, factor: f.name, suggestion: fixName(f.name) });
    for (const l of f.exists || f.reuse ? f.newLevels ?? [] : f.levels) if (NOT_ALLOWED.test(l)) out.push({ kind: "level", name: l, factor: f.name, suggestion: fixName(l) });
  }
  return out;
}
// How many existing objects get each kind of detail added: "block", "germplasm", "factor level".
function fillWhat(fills: Awaited<ReturnType<typeof compareObjects>>["fills"]) {
  return {
    block: fills.filter((f) => f.parent).length,
    germplasm: fills.filter((f) => f.germplasm).length, levels: fills.filter((f) => f.levels.length).length,
  };
}
const byNumberThenText = (a: string, b: string) => (Number(a) - Number(b)) || a.localeCompare(b);

// Plan and run both start here, so what is written is exactly what was shown.
// sensorDevices: each sensor's device once chosen (sensor -> device uri); with them, values already in PHIS are told apart by device.
export async function prepare(files: Files, edits?: Edits, sensorDevices?: Record<string, string>) {
  const plugins = await instrumentPlugins();
  const plugin = plugins.find((p) => p.detect(files));
  if (!plugin) {
    throw new OpenSilexError(400, `None of the known instruments recognises these files (${plugins.map((p) => p.label).join(", ")}).`);
  }
  let original, trial;
  try {
    original = plugin.parse(files);
    trial = applyEdits(original, edits); // what the user changed in the review; plan and run both start from the edited data
  } catch (err) {
    throw new OpenSilexError(400, err instanceof Error ? err.message : String(err));
  }

  // OpenSILEX's name filters match parts of names, so exact (case-insensitive) matching is done here.
  const same = (a: unknown, b: string) => String(a ?? "").trim().toLowerCase() === b.trim().toLowerCase(); // a stray space is not a different name
  // OpenSILEX's name filters are regexes, so names are escaped ("Tiril (G16)" is a name, not a pattern).
  // An experiment of the same name is filled in (existing.ts); two of them can't be told apart.
  const sameName = (await authedGet(`/core/experiments?name=${enc(escapeRegex(trial.experiment.name))}&page_size=50`)).result
    .filter((e) => same(e.name, trial.experiment.name));
  const experiment: Experiment | null = sameName.length === 1 ? await readExperiment(String(sameName[0].uri)) : null;

  // Which PHIS factor each file factor becomes (reused where possible) and, for a factor with a unit, its levels read as numbers.
  const factorChoices = await chooseFactors(original, edits, experiment);
  const reuse: FactorReuse = new Map(factorChoices.filter((c) => c.reuse || c.parsed.length).map((c) => [c.file, { name: c.reuse?.name, parsed: Object.fromEntries(c.parsed) }]));
  if (reuse.size) trial = applyEdits(original, edits, reuse);
  const inExperiment = new Set(await Promise.all((experiment?.factors ?? []).map((f) => compactUri(f.uri))));
  const finalName = (file: string) => reuse.get(file)?.name ?? edits?.factors?.[file]?.name ?? file;

  const germplasmNames = [...new Set(trial.objects.map((o) => o.germplasm).filter((g): g is string => !!g))];
  const existing: { name: string; id: string }[] = [];
  const missing: string[] = [];
  const ambiguous: { name: string; ids: string[] }[] = [];
  // A file's germplasm is a variety or accession: a species that happens to share its name (genotype "Bean" of species Bean) isn't it.
  await Promise.all(germplasmNames.map(async (name) => {
    const hits = (await authedGet(`/core/germplasm?name=${enc(escapeRegex(name))}&page_size=50`)).result.filter((g) => same(g.name, name) && !/species$/i.test(String(g.rdf_type ?? "")));
    if (hits.length === 1) existing.push({ name, id: hits[0].uri });
    else if (hits.length) ambiguous.push({ name, ids: hits.map((g) => g.uri) });
    else missing.push(name);
  }));
  // New germplasm needs a species; the user picks one of PHIS's.
  const speciesOptions = missing.length
    ? (await authedGet(`/core/germplasm?rdf_type=${enc("vocabulary:Species")}&page_size=500`)).result.map((s) => ({ id: s.uri, label: String(s.name ?? s.uri) }))
    : [];

  // Codes (G_alias): set where the germplasm has none in PHIS; an existing different code is kept.
  const codes = trial.germplasmCodes ?? {};
  const setCodes: { name: string; code: string }[] = [];
  const keptCodes: { name: string; code: string; inPhis: string }[] = [];
  await Promise.all(existing.filter((g) => codes[g.name]).map(async (g) => {
    const inPhis = String((await authedGetOne(`/core/germplasm/${enc(g.id)}`)).result.code ?? "").trim();
    if (!inPhis) setCodes.push({ name: g.name, code: codes[g.name] });
    else if (inPhis !== codes[g.name]) keptCodes.push({ name: g.name, code: codes[g.name], inPhis });
  }));
  for (const name of missing) if (codes[name]) setCodes.push({ name, code: codes[name] });
  setCodes.sort((a, b) => a.name.localeCompare(b.name));
  const warnings = [...trial.warnings, ...keptCodes.map((k) => `${k.name} already has the code ${k.inPhis} in PHIS; the file's ${k.code} isn't used.`)];

  // The devices that made the data, and the facility one of them stands in: that is where the objects are recorded (places.ts) and
  // what already stands there can be reused. The page sends its picked devices as an edit; until it does, the one the instrument's
  // own name matches is the pick (the review pre-selects it the same way).
  const byLabel = (a: { label: string }, b: { label: string }) => a.label.localeCompare(b.label);
  const devices = (await authedGet("/core/devices?page_size=500")).result.map((d) => ({ id: String(d.uri), label: String(d.name ?? d.uri) })).sort(byLabel);
  const source = (trial.source ?? "").trim().toLowerCase();
  const matched = source ? devices.filter((d) => d.label.toLowerCase().includes(source)) : [];
  // Filling in an experiment: the devices and provenance its latest values were stored with are the pick, if the provenance
  // is this instrument's (its name starts like the default one).
  const latest = experiment
    ? ((await authedPost(`/core/data/search?experiments=${enc(String(sameName[0].uri))}&page_size=1&order_by=${enc("date=desc")}`, [])).result as unknown as { provenance?: { uri?: string; prov_was_associated_with?: { uri: string }[] } }[])?.[0]?.provenance
    : undefined;
  const agents = new Set(await Promise.all((latest?.prov_was_associated_with ?? []).map((a) => compactUri(a.uri))));
  const usedDevices: string[] = [];
  for (const d of devices) if (agents.has(await compactUri(d.id))) usedDevices.push(d.id);
  const hasPlaces = trial.objects.some((o) => o.place);
  const facilityOf = hasPlaces ? await deviceFacilities(devices) : new Map();
  const facility = (edits?.devices ?? (usedDevices.length ? usedDevices : matched.length === 1 ? [matched[0].id] : [])).map((id) => facilityOf.get(id)).find(Boolean) ?? null;

  // Vocabulary the objects need that this PHIS lacks — added first.
  const needed = new Set(trial.objects.map((o) => o.rdfType));
  const vocabulary = await missingTerms(needed);
  const parents = new Set(trial.objects.map((o) => o.parent).filter(Boolean)); // the sample shows what is measured, not blocks
  const notThere = trial.objects.filter((o) => !experiment?.objects.has(o.name));
  // Objects already in PHIS that stand in the same place join this experiment instead of being made again.
  const standing = facility && edits?.reuseObjects !== false ? await findStanding(notThere, facility.id) : { found: new Map<string, string>(), ambiguous: new Set<string>() };
  const autoFound = new Set(standing.found.keys()); // what reuse found by itself: the note about it leaves out what the user matched
  const linked = await resolveLinks(edits?.objectLinks, notThere, standing.found); // matched by hand: join under the PHIS object's own uri
  const newObjects = notThere.filter((o) => !standing.found.has(o.name));
  const kindsOf = (objs: typeof newObjects) => {
    const k = new Map<string, number>();
    for (const o of objs) k.set(o.rdfType, (k.get(o.rdfType) ?? 0) + 1);
    return [...k].map(([type, count]) => ({ type: type.split(/[#:]/).pop()!.toLowerCase(), count }));
  };
  const germplasmIds = new Map(existing.map((g) => [g.name, g.id]));
  const compared = experiment ? await compareObjects(trial.objects, experiment, germplasmIds) : { fills: [], conflicts: [] };

  const variables = await resolveVariables(trial.variables ?? []);
  const variableGroupPlans = await resolveGroups(trial.variableGroups ?? []);
  const measurements = checkMeasurements(trial.measurements ?? []);
  const sensors = [...new Set(measurements.values.map((v) => v.metadata?.sensor).filter((s): s is string => !!s))].sort();
  const sensorDevice = sensors.length > 1 && sensorDevices
    ? new Map(await Promise.all(Object.entries(sensorDevices).filter(([s]) => sensors.includes(s)).map(async ([s, d]) => [s, await compactUri(d)] as const)))
    : undefined;
  // In an existing experiment, values PHIS already has (same object, variable and time) aren't written again.
  const timezone = trial.timezone ?? "UTC";
  const against = experiment && measurements.values.length
    ? newValues(measurements.values, await valuesIn(experiment, new Map(variables.existing.map((v) => [v.name, v.id])), timezone), sensorDevice)
    : { fresh: measurements.values, already: 0, differ: [] as string[] };

  const levels = new Map<string, Set<string>>();
  for (const o of trial.objects) for (const [f, l] of Object.entries(o.factors)) (levels.get(f) ?? levels.set(f, new Set()).get(f)!).add(l);

  const raw = await newRawFiles(trial, experiment ? { id: String(sameName[0].uri), objects: experiment.objects } : null);

  // What the review lets the user decide besides the data: who made it (the device is only pre-selected)
  // and who can see a NEW experiment.
  const placed = newObjects.filter((o) => o.place).length; // each is recorded as a Move to the facility its device stands in (places.ts)
  // Filling an existing experiment: its objects that were never moved get their place too.
  const unplaced = facility && experiment
    ? await withoutPlace(trial.objects.filter((o) => o.place && experiment.objects.has(o.name)).map((o) => ({ uri: experiment.objects.get(o.name)!, name: o.name, text: o.place! })))
    : [];
  const groups = (await authedGet("/security/groups?page_size=500")).result.map((g) => ({ id: String(g.uri), label: String(g.name ?? g.uri) })).sort(byLabel);
  // The general provenance the values go under: the instrument's own by name if PHIS has it. Ones an earlier import made for itself aren't offered.
  const provenancePage = await authedGet("/core/provenances?page_size=10000");
  // More than one page: a provenance of the default name could be missed and made twice, so the run refuses (run.ts).
  const provenancesCut = (provenancePage.metadata?.pagination?.totalCount ?? 0) > provenancePage.result.length;
  const provenances = provenancePage.result.map((p) => ({ id: String(p.uri), label: String(p.name ?? p.uri), legacy: isPerImportProvenance(p) }));
  const defaultName = trial.provenance ?? `${trial.source ?? plugin.label}_Parameters`;
  const provenanceOptions = provenances.filter((p) => !p.legacy).map(({ id, label }) => ({ id, label })).sort(byLabel);
  const family = (name: string) => name.split("_")[0].toLowerCase();
  let usedProvenance: string | undefined;
  if (latest?.uri) {
    const wanted = await compactUri(latest.uri);
    for (const p of provenanceOptions) if (family(p.label) === family(defaultName) && (await compactUri(p.id)) === wanted) usedProvenance = p.id;
  }
  const matchedProvenance = usedProvenance ?? provenanceOptions.find((p) => same(p.label, defaultName))?.id;

  const plan = {
    instrument: plugin.label,
    experiment: { ...trial.experiment, exists: !!experiment, ...(experiment ? { id: String(sameName[0].uri) } : {}), ...(sameName.length > 1 ? { sameName: sameName.length } : {}) },
    germplasm: {
      existing: existing.sort((a, b) => a.name.localeCompare(b.name)),
      missing: missing.sort(),
      ambiguous,
      codes: setCodes,
    },
    speciesOptions,
    factors: await Promise.all([...levels].map(async ([name, set]) => {
      const choice = factorChoices.find((c) => finalName(c.file) === name);
      const inPhis = experiment?.factors.find((f) => same(f.name, name));
      const all = [...set].sort(byNumberThenText);
      // A factor reused from PHIS: its own levels decide which are new (they are added to it, so every experiment holding it sees them).
      if (choice?.reuse) {
        const r = choice.reuse;
        return { name, levels: all, exists: true, parsed: choice.parsed, reuse: { ...r, linked: inExperiment.has(await compactUri(r.uri)) }, newLevels: all.filter((l) => !r.levels.some((x) => same(x, l))) };
      }
      return {
        name, levels: all,
        ...(choice?.newUnit ? { unit: choice.newUnit, parsed: choice.parsed } : {}),
        ...(choice?.matches ? { matches: choice.matches } : {}),
        ...(inPhis ? { exists: true, newLevels: all.filter((l) => !inPhis.levels.some((x) => same(x.name, l))) } : {}),
      };
    })),
    vocabulary,
    variables: {
      existing: variables.existing.map((v) => v.name),
      missing: variables.missing.map((v) => v.name),
      parts: variables.create.map((p) => ({ kind: p.kind, name: p.name, ...(p.symbol ? { symbol: p.symbol } : {}) })),
    },
    variableGroups: groupSummary(variableGroupPlans, new Map(variables.existing.map((v) => [v.name, v.id]))),
    measurements: {
      ...measurements.summary, count: against.fresh.length, timezone: trial.timezone ?? null,
      ...(experiment ? { alreadyInPhis: against.already, differ: { count: against.differ.length, examples: against.differ.slice(0, 3) } } : {}),
    },
    rawFiles: { count: raw.fresh.length, already: raw.already, photos: raw.fresh.every((f) => f.metadata.kind === "photo") },
    // ponytail: the type's name is the end of its uri (vocabulary:Plant, …#Block) — fine for these two.
    objects: {
      count: newObjects.length,
      kinds: kindsOf(newObjects),
      // Objects that already stand in the same place: they join this experiment under their own uri. Present when the facility is known.
      links: linked,
      ...(facility ? { reuse: { count: autoFound.size, kinds: kindsOf(notThere.filter((o) => autoFound.has(o.name))), ambiguous: [...standing.ambiguous], off: edits?.reuseObjects === false } } : {}),
      sample: newObjects.filter((o) => !parents.has(o.name)).slice(0, 5),
      ...(experiment ? {
        existing: trial.objects.length - newObjects.length,
        fills: { count: compared.fills.length, what: fillWhat(compared.fills) },
        conflicts: { count: compared.conflicts.length, examples: compared.conflicts.slice(0, 3) },
      } : {}),
    },
    // Where the objects stand: recorded only when a chosen device stands in a facility in PHIS (its facility is on the device).
    places: { count: placed + unplaced.length, facility, ...(unplaced.length ? { existing: unplaced.length } : {}) },
    options: { devices: devices.map((d) => (facilityOf.has(d.id) ? { ...d, facility: facilityOf.get(d.id) } : d)), groups, ...(usedDevices.length ? { usedDevices } : {}), ...(matched.length === 1 ? { matchedDevice: matched[0].id, matchedBecause: trial.source } : {}) },
    provenance: { options: provenanceOptions, ...(matchedProvenance ? { matched: matchedProvenance } : {}), defaultName },
    // The PlantEye sensors in the values: with two or more, each needs its own device.
    sensors,
    // What the file itself called things (the page keys its edits by these) and the edits applied.
    original: { experiment: original.experiment, ...namesIn(original), codes: original.germplasmCodes ?? {} },
    edits: edits ?? {},
    // Per file factor: the levels read as numbers ("15C" -> 15), shown in the review.
    factorChoices: factorChoices.map((c) => ({ file: c.file, parsed: c.parsed, ...(c.reuse ? { reuse: c.reuse.uri, auto: c.reuse.auto } : {}), ...(c.matches ? { ambiguous: true } : {}) })),
    warnings,
  };
  Object.assign(plan, { invalidNames: invalidFactorNames(plan.factors) });
  return { left: measurements.left, trial, plan, variables, variableGroupPlans, values: against.fresh, experiment, fills: compared.fills, reused: standing.found, unplaced, source: trial.source ?? plugin.label, provenanceNames: provenances.map((p) => p.label), provenancesCut, plugin, newRaw: raw.fresh };
}

export async function buildPlan(files: Files, edits?: Edits, sensorDevices?: Record<string, string>) {
  return (await prepare(files, edits, sensorDevices)).plan;
}
