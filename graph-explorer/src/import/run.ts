// The shared import engine, step 3: write what the plan showed, in dependency order —
// vocabulary -> variables (+ their parts) -> experiment -> germplasm (+ codes) -> factors (+ levels) -> scientific objects,
// containers (blocks) before what is part of them, each with its germplasm, factor levels, parent
// (all live on the object's copy in the experiment, so they're sent on creation) -> where the new objects stand (a Move to the
// facility the device stands in, places.ts) -> the measured values. Into an experiment that exists, the same order fills in only what PHIS
// lacks (existing.ts): new factors/levels/objects are created, existing objects get what they miss.
import { OpenSilexError, authedGet, authedGetOne, authedPost, authedPut, expandUri } from "../opensilex.ts";
import { NODE_TYPES, saveLevels, updateNode, updatePayloadFromDto } from "../node-types.ts";
import { addTerm } from "./ontology.ts";
import { placeBatches, recordPlaces, type Facility } from "./places.ts";
import { prepare, NOT_ALLOWED_LIST, type InvalidName } from "./plan.ts";
import { createPart, createVariable, type PartKind } from "./variables.ts";
import { createGeneralProvenance } from "./measurements.ts";
import { batchUris, dataCsvFiles, importDataCsv, newBatches, withOffset, type Row } from "./data-csv.ts";
import { valuesUnder, writeFill } from "./existing.ts";
import { writeGroup } from "./variable-groups.ts";
import type { Files } from "./plugins.ts";
import type { Edits } from "./edits.ts";
import { rawProvenance, storeRawFile } from "../raw-files.ts";

const enc = encodeURIComponent;
const OBJECTS_AT_ONCE = 4;
const firstUri = (r: { result: unknown }) => String([r.result].flat()[0]);
const PART_LABEL: Record<PartKind, string> = { entities: "entity", characteristics: "characteristic", methods: "method", units: "unit" };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const andList = (items: (string | 0)[]) => {
  const xs = items.filter((x): x is string => !!x);
  return xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;
};

// `progress` is called after each write (never before the checks pass), so a caller can show it.
export type Progress = { step: string; done: number; total: number };
// devices: what made the data (optional, from the plan's list). Who ran it is the account PHIS records. share: who sees a NEW experiment — "public" (the
// default, as before), "private", or a group's uri. note: keep a note of the import (on by default in the page).
// provenance: one of plan.provenance.options, or newProvenance: a name for a new one; neither = the matched one, else a new
// one named plan.provenance.defaultName. sensorDevices: sensor -> device uri, needed when the values have 2+ sensors.
export type Choices = { stop?: () => boolean; species?: string; newSpecies?: string; devices?: string[]; share?: string; note?: boolean; edits?: Edits; provenance?: string; newProvenance?: string; sensorDevices?: Record<string, string> };
// PHIS writes one file as one transaction. phis-test's database (256 MB cache) cancelled one at about 3000 values, and PHIS's
// own retry then crashes, so the files stay well under that.
const VALUES_PER_FILE = 2000;
export function inFiles<T extends unknown[]>(rows: T[]): T[][] {
  const files: T[][] = [];
  let size = VALUES_PER_FILE;
  for (const row of rows) {
    if (size + row.length > VALUES_PER_FILE) { files.push([]); size = 0; }
    files[files.length - 1].push(row);
    size += row.length;
  }
  return files;
}
const MOTIVATION_DESCRIBING = "http://www.w3.org/ns/oa#describing";
// Thrown by the step counter when the user pressed Stop: what is already in PHIS stays, the rest is not written.
class Stopped extends Error {}
export async function runImport(files: Files, choices: Choices, progress: (p: Progress) => void = () => {}) {
  // The devices picked in the dialog are also the ones whose facility places the objects (the page sends them as an edit once they change).
  const edits = choices.devices && !choices.edits?.devices ? { ...choices.edits, devices: choices.devices } : choices.edits;
  const { trial, plan, variables, variableGroupPlans, values, experiment, fills, reused, unplaced, source, provenanceNames, provenancesCut, plugin, newRaw } = await prepare(files, edits, choices.sensorDevices);

  // Everything that would stop the import is checked before the first write.
  const blockers: string[] = [];
  if (plan.experiment.sameName) blockers.push(`${plan.experiment.sameName} experiments in PHIS are named "${plan.experiment.name}", so it isn't clear which one to fill in.`);
  for (const a of plan.germplasm.ambiguous) blockers.push(`"${a.name}" matches ${a.ids.length} germplasm in PHIS, so it isn't clear which one is meant.`);
  // New germplasm needs a species: one of PHIS's, or one added first (named here, when PHIS lacks it).
  const newSpecies = choices.newSpecies?.trim();
  if (plan.germplasm.missing.length) {
    const sameName = newSpecies ? plan.speciesOptions.find((o) => o.label.toLowerCase() === newSpecies.toLowerCase()) : undefined;
    if (sameName) blockers.push(`There is already a species named "${sameName.label}" in PHIS; choose it from the list.`);
    else if (choices.newSpecies !== undefined ? !newSpecies : !plan.speciesOptions.some((o) => o.id === choices.species)) blockers.push("Choose the species for the new germplasm.");
  }
  for (const f of plan.factors) if (f.matches) blockers.push(`"${f.name}" matches ${f.matches.length} factors in PHIS, so it isn't clear which one is meant: pick one in the review, or choose to make a new one.`);
  for (const n of (plan as unknown as { invalidNames: InvalidName[] }).invalidNames) blockers.push(`The ${n.kind === "factor" ? "factor" : `level of ${n.factor}`} "${n.name}" can't be created: PHIS doesn't accept ${NOT_ALLOWED_LIST} in a name. Change it under Factors with ✎ Edit (for example "${n.suggestion}").`);
  if (choices.devices?.some((id) => !plan.options.devices.some((d) => d.id === id))) blockers.push("That device isn't in PHIS.");
  const share = choices.share ?? "public";
  if (!experiment && !["public", "private"].includes(share) && !plan.options.groups.some((g) => g.id === share)) blockers.push("That group isn't in PHIS.");
  // The general provenance: a chosen one, a new name, or (neither) the instrument's own, made if PHIS lacks it.
  const newProvenance = choices.newProvenance?.trim();
  if (provenancesCut) blockers.push("PHIS has more provenances than the portal can read at once, so it can't tell whether the provenance already exists. Ask an administrator to remove unused provenances.");
  if (choices.provenance && choices.newProvenance !== undefined) blockers.push("Choose a provenance from the list or name a new one, not both.");
  if (choices.provenance && !plan.provenance.options.some((p) => p.id === choices.provenance)) blockers.push("That provenance isn't in PHIS.");
  if (choices.newProvenance !== undefined) {
    const taken = provenanceNames.find((n) => n.trim().toLowerCase() === newProvenance!.toLowerCase());
    if (!newProvenance) blockers.push("Name the new provenance.");
    else if (taken) blockers.push(`There is already a provenance named "${taken}" in PHIS; choose it from the list.`);
  }
  // Two or more sensors: each is its own device, so their values at one time can be told apart.
  const sensorDevice = new Map<string, string>();
  if (plan.sensors.length > 1) {
    for (const s of plan.sensors) {
      const device = choices.sensorDevices?.[s];
      const other = [...sensorDevice].find(([, d]) => d === device)?.[0];
      if (!device) blockers.push(`Choose the device for PlantEye sensor ${s}.`);
      else if (!plan.options.devices.some((d) => d.id === device)) blockers.push(`The device for PlantEye sensor ${s} isn't in PHIS.`);
      else if (other) blockers.push(`PlantEye sensor ${s} has the same device as sensor ${other}; each sensor needs its own.`);
      else sensorDevice.set(s, device);
    }
  }
  if (blockers.length) throw new OpenSilexError(409, blockers.join(" "));
  const provenanceName = newProvenance || (choices.provenance || plan.provenance.matched ? undefined : plan.provenance.defaultName);
  const makesProvenance = !!(values.length && provenanceName);
  // One row per object, time and sensor (all its variables); one CSV file, and so one batch in PHIS, per VALUES_PER_FILE values.
  const rowsOf = new Map<string, typeof values>();
  for (const v of values) {
    const key = JSON.stringify([v.object, v.date, v.metadata?.sensor ?? ""]);
    (rowsOf.get(key) ?? rowsOf.set(key, []).get(key)!).push(v);
  }
  const rowGroups = [...rowsOf.values()];
  const valueFiles = inFiles(rowGroups);
  const fileCount = valueFiles.length;

  const done = { vocabulary: 0, parts: 0, variables: 0, groups: 0, species: 0, experiment: experiment?.id ?? "", germplasm: 0, codes: 0, factors: 0, levels: 0, objects: 0, reused: 0, filled: 0, placed: 0, provenance: "", values: 0, raw: 0, note: undefined as boolean | undefined, batches: [] as { batch: string; count: number }[] };
  const notThere = trial.objects.filter((o) => !experiment?.objects.has(o.name));
  const newObjects = notThere.filter((o) => !reused.has(o.name));
  const joining = notThere.filter((o) => reused.has(o.name)); // already in PHIS, in the same place: they join this experiment under their own uri
  // A joining object may already have values at the same time under the chosen provenance (from its other experiment):
  // PHIS would refuse the whole file, and again on every repeat. Checked before the first write.
  const chosenProvenance = makesProvenance ? undefined : choices.provenance || plan.provenance.matched;
  const joiningWithValues = new Map(joining.filter((o) => values.some((v) => v.object === o.name)).map((o) => [o.name, reused.get(o.name)!]));
  if (values.length && chosenProvenance && joiningWithValues.size) {
    const there = await valuesUnder(chosenProvenance, joiningWithValues, new Map(variables.existing.map((v) => [v.name, v.id])), trial.timezone ?? "UTC");
    const clash = values.filter((v) => there.has(`${v.object}|${v.variable}|${v.date}`));
    if (clash.length) {
      const names = [...new Set(clash.map((v) => v.object))];
      const label = plan.provenance.options.find((p) => p.id === chosenProvenance)?.label ?? chosenProvenance;
      throw new OpenSilexError(409, `${plural(clash.length, "value")} of ${plural(names.length, "object")} that already ${names.length === 1 ? "stands" : "stand"} there (${names.slice(0, 3).join(", ")}${names.length > 3 ? ", …" : ""}) ${clash.length === 1 ? "is" : "are"} already in PHIS at the same time under the provenance "${label}", from another experiment, so PHIS would refuse them. Choose another provenance, or switch off reusing objects.`);
    }
  }
  // Where the new objects stand: a Move to the facility the picked device stands in, if it stands in one in PHIS.
  const facility = plan.places.facility as Facility | null;
  const placeItems = facility ? newObjects.filter((o) => o.place).map((o) => ({ name: o.name, text: o.place! })) : [];
  const placeCount = placeItems.length + (facility ? unplaced.length : 0); // new objects, and objects of the filled experiment that were never moved
  const newFactors = plan.factors.filter((f) => !f.exists);
  const grownFactors = plan.factors.filter((f) => f.newLevels?.length || (f.reuse && !f.reuse.linked));
  const codeOf = new Map(plan.germplasm.codes.map((c) => [c.name, c.code]));
  const existingCodes = plan.germplasm.existing.filter((g) => codeOf.has(g.name));
  const total = plan.vocabulary.length + variables.create.length + variables.missing.length + plan.variableGroups.filter((g) => !g.exists || g.newMembers).length + (experiment ? 0 : 1) + (newSpecies && plan.germplasm.missing.length ? 1 : 0) + plan.germplasm.missing.length + existingCodes.length
    + newFactors.length + grownFactors.length + newObjects.length + joining.length + fills.length + placeBatches(placeCount)
    + (makesProvenance ? 1 : 0) + fileCount + newRaw.length;
  let steps = 0;
  let stopped = false, batchesBefore: Set<string> | undefined;
  const tick = (step: string) => { progress({ step, done: ++steps, total }); if (choices.stop?.()) throw new Stopped(); };
  try {
    for (const term of plan.vocabulary) {
      await addTerm(term.uri);
      done.vocabulary++;
      tick(`Added ${term.label} to PHIS`);
    }

    // Variables don't belong to the experiment: like vocabulary, they're kept and reused if it fails.
    for (const part of variables.create) {
      await createPart(variables, part);
      done.parts++;
      tick(`Added the ${PART_LABEL[part.kind]} ${part.name}`);
    }
    const variableUri = new Map(variables.existing.map((v) => [v.name, v.id]));
    for (const v of variables.missing) {
      variableUri.set(v.name, await createVariable(variables, v));
      done.variables++;
      tick(`Creating variables: ${done.variables} of ${variables.missing.length}`);
    }
    // Groups of variables (a histogram's bins), now that every member exists.
    for (const g of variableGroupPlans) {
      if (await writeGroup(g, variableUri)) {
        done.groups++;
        tick(`Grouping variables: ${done.groups} of ${plan.variableGroups.filter((x) => !x.exists || x.newMembers).length}`);
      }
    }

    if (!experiment) {
      done.experiment = firstUri(await authedPost("/core/experiments", {
        name: plan.experiment.name,
        start_date: plan.experiment.startDate,
        objective: `Imported from ${plan.instrument}.`,
        // Public (the default), or nobody but this app's account sees it in PHIS (OpenSILEX defaults to private) —
        // unless the user chose private or one group to share it with.
        is_public: share === "public",
        ...(share !== "public" && share !== "private" ? { groups: [share] } : {}),
      }));
      tick("Created the experiment");
    }

    const germplasm = new Map(plan.germplasm.existing.map((g) => [g.name, g.id]));
    let species = choices.species;
    if (newSpecies && plan.germplasm.missing.length) {
      species = firstUri(await authedPost("/core/germplasm", { name: newSpecies, rdf_type: "vocabulary:Species", is_public: true }));
      done.species++;
      tick(`Added the species ${newSpecies}`);
    }
    for (const name of plan.germplasm.missing) {
      // ponytail: new germplasm are always varieties; let the plugin say so per instrument once one
      // brings accessions or lines.
      germplasm.set(name, firstUri(await authedPost("/core/germplasm", { name, rdf_type: "vocabulary:Variety", species, is_public: true, ...(codeOf.has(name) ? { code: codeOf.get(name) } : {}) })));
      done.germplasm++;
      tick(`Creating germplasm: ${done.germplasm} of ${plan.germplasm.missing.length}`);
    }

    // An existing germplasm's code: its whole record goes back (the PUT replaces it), with the code.
    for (const g of existingCodes) {
      const dto = (await authedGetOne(`/core/germplasm/${enc(g.id)}`)).result;
      await authedPut("/core/germplasm", { ...updatePayloadFromDto(g.id, String(dto.name ?? g.name), dto, NODE_TYPES.germplasm), code: codeOf.get(g.name) });
      done.codes++;
      tick(`Setting variety codes: ${done.codes} of ${existingCodes.length}`);
    }

    const levels = new Map<string, string>(); // "factor|level" -> uri
    for (const f of plan.factors) {
      const inPhis = experiment?.factors.find((x) => x.name.toLowerCase() === f.name.toLowerCase());
      let id = inPhis?.uri;
      if (f.reuse) {
        // A factor PHIS already has: new levels go into it (read fresh, the PUT replaces the whole factor) and it is linked into this experiment.
        id = f.reuse.uri;
        if (f.newLevels?.length) {
          const dto = (await authedGetOne(`/core/experiments/factors/${enc(id)}`)).result as unknown as Parameters<typeof saveLevels>[0];
          await saveLevels(dto, [...dto.levels, ...f.newLevels.map((name) => ({ name }))]);
          done.levels += f.newLevels.length;
        }
        if (!f.reuse.linked) await updateNode(NODE_TYPES.experiment, done.experiment, { link: { field: "factors", uris: [id] } });
        tick(`Using the factor ${f.reuse.name}`);
      } else if (!inPhis) {
        id = firstUri(await authedPost("/core/experiments/factors", { name: f.name, experiment: done.experiment, ...(f.unit ? { exact_match: [f.unit.id] } : {}), levels: f.levels.map((name) => ({ name })) }));
        done.factors++;
        tick(`Creating factors: ${done.factors} of ${newFactors.length}`);
      } else if (f.newLevels?.length) {
        await saveLevels(inPhis, [...inPhis.levels, ...f.newLevels.map((name) => ({ name }))]);
        done.levels += f.newLevels.length;
        tick(`Added ${plural(f.newLevels.length, "level")} to ${inPhis.name}`);
      }
      for (const l of (await authedGet(`/core/experiments/factors/${enc(id!)}/levels`)).result) levels.set(`${f.name}|${l.name}`, l.uri);
    }

    // One POST per object (no batch endpoint in this OpenSILEX), OBJECTS_AT_ONCE in flight: each costs
    // OpenSILEX ~0.5-1 CPU-s, and with no CPU limit 4-5 at a time is ~2x faster; more gains nothing
    // on the 4-vCPU node (measured 2026-09-30). A failure stops the next batch.
    // Containers first, so a plant's block has a uri when the plant is sent.
    const objectUri = new Map<string, string>(experiment?.objects ?? []);
    const write = async (o: (typeof trial.objects)[number]) => {
      const relations = [
        ...(o.germplasm ? [{ property: "vocabulary:hasGermplasm", value: germplasm.get(o.germplasm), inverse: false }] : []),
        ...Object.entries(o.factors).map(([f, l]) => ({ property: "vocabulary:hasFactorLevel", value: levels.get(`${f}|${l}`), inverse: false })),
        ...(o.parent ? [{ property: "vocabulary:isPartOf", value: objectUri.get(o.parent), inverse: false }] : []),
      ];
      const existing = reused.get(o.name);
      if (existing) {
        await authedPost("/core/scientific_objects", { uri: existing, name: o.name, rdf_type: o.rdfType, experiment: done.experiment, relations });
        objectUri.set(o.name, existing);
        done.reused++;
        tick(`Adding objects that already stand there: ${done.reused} of ${joining.length}`);
        return;
      }
      objectUri.set(o.name, firstUri(await authedPost("/core/scientific_objects", { name: o.name, rdf_type: o.rdfType, experiment: done.experiment, relations })));
      done.objects++;
      tick(`Creating scientific objects: ${done.objects} of ${newObjects.length}`);
    };
    for (const pass of [[...newObjects, ...joining].filter((o) => !o.parent), [...newObjects, ...joining].filter((o) => o.parent)]) {
      for (let i = 0; i < pass.length; i += OBJECTS_AT_ONCE) await Promise.all(pass.slice(i, i + OBJECTS_AT_ONCE).map(write));
    }
    // Existing objects get what they lack (their block now has a uri), one PUT each.
    for (let i = 0; i < fills.length; i += OBJECTS_AT_ONCE) {
      await Promise.all(fills.slice(i, i + OBJECTS_AT_ONCE).map(async (fill) => {
        await writeFill(fill, done.experiment, { germplasm, levels, objects: objectUri });
        done.filled++;
        tick(`Filling in existing objects: ${done.filled} of ${fills.length}`);
      }));
    }

    if (placeCount) {
      const day = (plan.measurements.first ?? new Date().toISOString()).slice(0, 10);
      const list = [...placeItems.map((p) => ({ uri: objectUri.get(p.name)!, text: p.text })), ...(facility ? unplaced.map((u) => ({ uri: u.uri, text: u.text })) : [])];
      await recordPlaces(list, facility!.id, day, () => tick(`Recording where the objects stand in ${facility!.name}`));
      done.placed = placeCount;
    }

    // The measured values, under the general provenance, through PHIS's CSV import: one file (one batch) at a time.
    if (values.length) {
      const tz = trial.timezone ?? "UTC";
      if (makesProvenance) {
        done.provenance = await createGeneralProvenance(provenanceName!, source);
        tick("Created the provenance of the measurements");
      } else done.provenance = choices.provenance || plan.provenance.matched!;
      const picked = await Promise.all((choices.devices ?? []).map(expandUri));
      const ofSensor = new Map(await Promise.all([...sensorDevice].map(async ([s, d]) => [s, await expandUri(d)] as const)));
      const sensorOwn = new Set(ofSensor.values()); // on a sensor's row, no sensor's device counts as picked (the review preselects one)
      const variableFull = new Map(await Promise.all([...variableUri].map(async ([n, u]) => [n, await expandUri(u)] as const)));
      batchesBefore = await batchUris().then((u) => new Set(u), () => undefined); // only for the undo: never a reason to stop the import
      for (const part of valueFiles) {
        const rows: Row[] = await Promise.all(part.map(async (group) => {
          const own = ofSensor.get(group[0].metadata?.sensor ?? "");
          return {
            object: await expandUri(objectUri.get(group[0].object)!),
            date: withOffset(group[0].date, tz),
            devices: own ? [own, ...picked.filter((d) => !sensorOwn.has(d))] : picked,
            values: new Map(group.map((v) => [variableFull.get(v.variable)!, v.value])),
          };
        }));
        await importDataCsv(dataCsvFiles(rows)[0], done.provenance, done.experiment);
        done.values += part.reduce((n, g) => n + g.length, 0);
        tick(`Writing measurements: ${done.values} of ${values.length}`);
      }
    }
    // The raw files that came in the upload, each on its object. A repeat stores only what is missing.
    if (newRaw.length) {
      const prov = (await rawProvenance(plugin, true))!;
      for (let i = 0; i < newRaw.length; i += OBJECTS_AT_ONCE) {
        await Promise.all(newRaw.slice(i, i + OBJECTS_AT_ONCE).map(async (f) => {
          await storeRawFile({ provenance: prov, experiment: done.experiment, target: objectUri.get(f.object)!, date: f.date, filename: f.filename, metadata: f.metadata, bytes: files.get(f.path)! });
          done.raw++;
          tick(`Storing raw files: ${done.raw} of ${newRaw.length}`);
        }));
      }
    }
    // A note of what this import did, on the experiment. It also says who ran it and which sensor measured (neither can go on
    // the values), so it is written whenever either is known and values were written; a repeat that writes none adds it only
    // when asked. The data is already in PHIS, so a failed note is reported, never an import failure.
    if (choices.note || (done.values && plan.sensors.length === 1)) {
      try {
        const names = [...files.keys()].filter((p) => !p.endsWith("/")).sort();
        const made = [
          done.objects && plural(done.objects, "scientific object"), done.germplasm && `${done.germplasm} new germplasm`, done.factors && plural(done.factors, "factor"),
          done.variables && plural(done.variables, "variable"), done.values && `${done.values.toLocaleString("en")} measured values`, done.raw && plural(done.raw, "raw file"), done.filled && `${done.filled} existing objects filled in`,
        ].filter(Boolean);
        const m = plan.measurements;
        const left = m ? [m.skipped.empty && `${m.skipped.empty} empty cells`, m.skipped.notNumbers.count && `${m.skipped.notNumbers.count} non-numbers`, m.skipped.contradictions.count && `${m.skipped.contradictions.count} contradicting values`].filter(Boolean) : [];
        const text = [
          `Imported from ${plan.instrument} by the Graph Explorer on ${new Date().toISOString().slice(0, 10)}.`,
          plan.sensors.length === 1 ? `PlantEye sensor: ${plan.sensors[0]}.` : "",
          `Files: ${names.join(", ")}.`,
          made.length ? `Written: ${made.join(", ")}.` : "Nothing new was written; everything was already in PHIS.",
          left.length ? `Left out: ${left.join(", ")}.` : "",
          plan.warnings.length ? `Warnings: ${plan.warnings.slice(0, 10).join(" ")}` : "",
        ].filter(Boolean).join(" ");
        await authedPost("/core/annotations", { description: text.slice(0, 3000), motivation: MOTIVATION_DESCRIBING, targets: [done.experiment] });
        done.note = true;
      } catch {
        done.note = false;
      }
    }
  } catch (err) {
    if (err instanceof Stopped) stopped = true;
    else {
    // Whatever it got to, importing the same files again finishes the job: the experiment then exists
    // and is filled in, so nothing is written twice.
    const wrote = [
      !experiment && done.experiment && "created the experiment",
      done.germplasm && `created ${plural(done.germplasm, "new germplasm", "new germplasm")}`,
      done.factors && `created ${plural(done.factors, "factor")}`,
      done.levels && `added ${plural(done.levels, "factor level")}`,
      done.objects && `created ${done.objects} of ${newObjects.length} scientific objects`,
      done.reused && `added ${done.reused} of ${joining.length} objects that already stand there`,
      done.filled && `filled in ${done.filled} of ${fills.length} existing ones`,
      done.placed && `recorded where ${done.placed} objects stand`,
      done.values && `written ${done.values} of ${values.length} measured values`,
      done.raw && `stored ${done.raw} of ${newRaw.length} raw files`,
    ];
    // A provenance it made is kept (shared, not the experiment's); a new name would be refused as taken next time.
    const madeProvenance = makesProvenance && done.provenance ? ` It also created the provenance "${provenanceName}": choose it from the provenance list next time.` : "";
    const kept = done.vocabulary || done.parts || done.variables || done.groups
      ? `Only ${andList([done.vocabulary && plural(done.vocabulary, "vocabulary term"), done.parts && plural(done.parts, "variable part"), done.variables && plural(done.variables, "variable"), done.groups && plural(done.groups, "variable group")])} ${done.vocabulary + done.parts + done.variables + done.groups === 1 ? "was" : "were"} added to PHIS (kept, and reused next time).`
      : "";
    const what = done.experiment && wrote.some(Boolean)
      ? `It had ${andList(wrote.map((x) => x || 0))} in "${plan.experiment.name}".${madeProvenance} Import the same files again to finish: what is already in PHIS is skipped, nothing is written twice.`
      : madeProvenance ? `${kept ? `${kept} ` : ""}${madeProvenance.trim()} Import the same files again to finish.`
      : kept || "Nothing was written.";
    throw new OpenSilexError(err instanceof OpenSilexError ? err.status : 502, `The import stopped part-way: ${(err instanceof Error ? err.message : String(err)).replace(/\.$/, "")}. ${what}`);
    }
  }
  if (batchesBefore) done.batches = await newBatches(batchesBefore, done.provenance, done.experiment).catch(() => []); // what "Undo this import" can take back
  return {
    experiment: { id: done.experiment, type: "experiment", label: plan.experiment.name },
    ...(stopped ? { stopped: true } : {}),
    created: { species: done.species, germplasm: done.germplasm, codes: done.codes, factors: done.factors, objects: done.objects, reused: done.reused, filled: done.filled, placed: done.placed, levels: done.levels, vocabulary: done.vocabulary, variables: done.variables, variableGroups: done.groups, values: done.values, ...(done.raw ? { raw: done.raw } : {}), ...(done.note !== undefined ? { note: done.note } : {}) },
    // Only the measured values of this run can be undone (shown on the finished screen, never from a list): what the delete route needs.
    ...(done.batches.length ? { undo: { provenance: done.provenance, experiment: await expandUri(done.experiment), batches: done.batches } } : {}),
  };
}
