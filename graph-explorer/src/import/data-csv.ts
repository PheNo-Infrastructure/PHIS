// Measured values as PHIS's CSV import takes them (POST /core/data/import): unlike POST /core/data, it gives each file a
// batch id, so one import can be undone on its own. Layout tested on phis-test: the header, two description rows PHIS
// skips, then one row per object and time. PHIS skips empty cells.
import { OpenSilexError, authedPostForm } from "../opensilex.ts";

// All URIs expanded; `values` is keyed by variable URI.
export type Row = { object: string; date: string; devices: string[]; values: Map<string, number> };

// "2025-07-01T08:00:00" in Europe/Oslo -> "2025-07-01T08:00:00+02:00".
export function withOffset(local: string, timeZone: string): string {
  const format = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });
  // "GMT+02:00", or a bare "GMT" at zero.
  const offsetAt = (ms: number) => format.formatToParts(ms).find((p) => p.type === "timeZoneName")!.value.slice(3) || "+00:00";
  const minutes = (offset: string) => Number(offset[0] + "1") * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4, 6)));
  // The offset belongs to an instant: guess it from the local time read as UTC, then ask again at the corrected instant.
  const asUtc = Date.parse(`${local}Z`);
  return local + offsetAt(asUtc - minutes(offsetAt(asUtc)) * 60_000);
}

const cell = (text: string) => (/[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);

export function dataCsvFiles(rows: Row[], maxRows = 10000): string[] {
  const files: string[] = [];
  for (let at = 0; at < rows.length; at += maxRows) {
    const part = rows.slice(at, at + maxRows);
    const devices = Array<string>(Math.max(...part.map((r) => r.devices.length))).fill("device");
    const variables = [...new Set(part.flatMap((r) => [...r.values.keys()]))];
    const header = ["scientific_object", ...devices, "date", ...variables];
    const description = ["description", ...header.slice(1).map(() => "")];
    const data = part.map((r) => [r.object, ...devices.map((_, i) => r.devices[i] ?? ""), r.date, ...variables.map((v) => String(r.values.get(v) ?? ""))]);
    files.push([header, description, description, ...data].map((line) => line.map(cell).join(",") + "\r\n").join(""));
  }
  return files;
}

// Every `value` PHIS names inside one error group, however it nests them (by row, by column).
const named = (group: unknown): string[] =>
  typeof group !== "object" || group === null ? [String(group)]
  : "value" in group ? [String(group.value)]
  : Object.values(group).flatMap(named);

// PHIS answers 200 even when it refuses the file, so only validCSV: true counts as written.
export async function importDataCsv(csv: string, provenance: string, experiment: string): Promise<void> {
  const form = new FormData();
  form.append("file", new Blob([csv], { type: "text/csv" }), "data.csv");
  const answer = await authedPostForm(`/core/data/import?provenance=${encodeURIComponent(provenance)}&experiment=${encodeURIComponent(experiment)}`, form);
  const report = (answer.result as { dataErrors?: Record<string, unknown> } | null)?.dataErrors ?? {};
  if (report.validCSV === true) return;
  const problems = Object.entries(report)
    .filter(([name, group]) => /error|invalid|duplicat|missing|ambig/i.test(name) && typeof group === "object" && group !== null && Object.keys(group).length)
    .map(([name, group]) => `${name}: ${named(group).slice(0, 3).join(", ")}`);
  if (report.tooLargeDataset === true) problems.unshift("too many rows");
  throw new OpenSilexError(409, `PHIS refused the data file (${problems.join("; ") || "no reason given"}).`);
}
