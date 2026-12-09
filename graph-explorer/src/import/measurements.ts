// Measured values: checked here (skip and report — nothing is guessed), then written (run.ts) under one general
// provenance shared by every import of the instrument ("PlantEye_Parameters"), through PHIS's CSV import
// (data-csv.ts): one file per 10000 rows, each its own batch, so one import can be undone by its batch_uri.
// A row is one object, time and sensor; the devices (the sensor's own, then the picked ones) are its device columns.
// Per-value metadata can't go through the CSV import, so the sensor is not kept on the value: one sensor is named in
// the import's annotation, several each get a device.
import { authedPost } from "../opensilex.ts";
import type { TrialData } from "./plugins.ts";

type Raw = NonNullable<TrialData["measurements"]>[number];
export type Value = { object: string; variable: string; date: string; value: number; metadata?: Record<string, string> };
const EXAMPLES = 3;

export function checkMeasurements(raw: Raw[]) {
  let empty = 0;
  const notNumbers: string[] = [];
  const left: { object: string; variable: string; date: string; reason: string; text: string }[] = []; // every row not written, for the review's window
  const byKey = new Map<string, Value[]>();
  for (const m of raw) {
    const text = m.value.trim();
    if (!text) { empty++; left.push({ object: m.object, variable: m.variable, date: m.date, reason: "empty", text: "" }); continue; }
    const value = Number(text);
    if (!Number.isFinite(value)) { left.push({ object: m.object, variable: m.variable, date: m.date, reason: "not a number", text }); notNumbers.push(`${m.object}, ${m.variable}, ${m.date.replace("T", " ")}: "${text}"`); continue; }
    const key = `${m.object}|${m.variable}|${m.date}|${m.metadata?.sensor ?? ""}`; // two sensors measuring the same plant are two values
    (byKey.get(key) ?? byKey.set(key, []).get(key)!).push({ ...m, value });
  }
  // The same value twice is one value; two different ones for the same plant, trait and time are a
  // contradiction — neither is written.
  const values: Value[] = [];
  const contradictions: string[] = [];
  for (const list of byKey.values()) {
    const distinct = [...new Set(list.map((v) => v.value))];
    if (distinct.length === 1) values.push(list[0]);
    else { for (const v of list) left.push({ object: v.object, variable: v.variable, date: v.date, reason: "the file gives two different values", text: String(v.value) }); contradictions.push(`${list[0].object}, ${list[0].variable}, ${list[0].date.replace("T", " ")}: ${distinct.join(" or ")}`); }
  }
  const dates = values.map((v) => v.date).sort();
  return {
    values, left,
    summary: {
      count: values.length,
      objects: new Set(values.map((v) => v.object)).size,
      variables: new Set(values.map((v) => v.variable)).size,
      days: new Set(dates.map((d) => d.slice(0, 10))).size,
      first: dates[0] ?? null,
      last: dates.at(-1) ?? null,
      skipped: {
        empty,
        notNumbers: { count: notNumbers.length, examples: notNumbers.slice(0, EXAMPLES) },
        contradictions: { count: contradictions.length, examples: contradictions.slice(0, EXAMPLES) },
      },
    },
  };
}

const firstUri = (r: { result: unknown }) => String([r.result].flat()[0]);
// A provenance an earlier import made for itself (legacy: imports used to make one each). Anything else is general:
// shared, and never deleted as a side effect.
export const isPerImportProvenance = (p: Record<string, unknown>) => /^Imported from .+ by the Graph Explorer: /.test(String(p.description ?? ""));
// A general provenance: how an instrument's values are produced, shared by all its imports (dates, devices and who ran it are elsewhere).
export async function createGeneralProvenance(name: string, source: string): Promise<string> {
  return firstUri(await authedPost("/core/provenances", {
    name, description: `Values from ${source} exports.`,
    prov_activity: [{ rdf_type: "http://www.w3.org/ns/prov#Activity" }],
  }));
}
