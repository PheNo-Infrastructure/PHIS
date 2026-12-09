// Measured values as PHIS's CSV import takes them (POST /core/data/import): unlike POST /core/data, it gives each file a
// batch id, so one import can be undone on its own. Layout tested on phis-test: the header, two description rows PHIS
// skips, then one row per object and time. PHIS skips empty cells.
import { OpenSilexError, authedGet, authedPostForm } from "../opensilex.ts";
import { countValues } from "../routes/experiment-delete.ts";

// All URIs expanded; `values` is keyed by variable URI.
export type Row = { object: string; date: string; devices: string[]; values: Map<string, number> };

// "2025-07-01T08:00:00" in Europe/Oslo -> "2025-07-01T08:00:00+02:00".
export function withOffset(local: string, timeZone: string): string {
  const format = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });
  // "GMT+02:00", or a bare "GMT" at zero.
  const offsetAt = (ms: number) => format.formatToParts(ms).find((p) => p.type === "timeZoneName")!.value.slice(3) || "+00:00";
  const minutes = (offset: string) => Number(offset[0] + "1") * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4, 6)));
  const asUtc = Date.parse(`${local}Z`);
  // The offsets in force a day either side; an offset fits if the instant it gives really has it.
  const [before, after] = [-1, 1].map((day) => offsetAt(asUtc + day * 86_400_000));
  const fits = (offset: string) => offsetAt(asUtc - minutes(offset) * 60_000) === offset;
  // As Java does: an hour that happens twice is the earlier one (`before`), and so is the offset of an hour that never happens.
  return local + (!fits(before) && fits(after) ? after : before);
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

// PHIS answers 200 even when it refuses the file. validCSV is set after validation and a failed insert does not always
// take it back, so written means validCSV: true and nothing reported.
export async function importDataCsv(csv: string, provenance: string, experiment: string): Promise<void> {
  const form = new FormData();
  form.append("file", new Blob([csv], { type: "text/csv" }), "data.csv");
  const answer = await authedPostForm(`/core/data/import?provenance=${encodeURIComponent(provenance)}&experiment=${encodeURIComponent(experiment)}`, form);
  const report = (answer.result as { dataErrors?: Record<string, unknown> } | null)?.dataErrors ?? {};
  const problems = Object.entries(report)
    .filter(([name, group]) => /error|invalid|duplicat|missing|ambig|emptyHeader/i.test(name) && typeof group === "object" && group !== null && Object.keys(group).length)
    .map(([name, group]) => `${name}: ${[...new Set(named(group))].slice(0, 3).join(", ")}`);
  if (report.errorMessage) problems.unshift(String(report.errorMessage));
  if (report.tooLargeDataset === true) problems.unshift("too many rows");
  if (report.validCSV === true && !problems.length) return;
  throw new OpenSilexError(409, `PHIS refused the data file (${problems.join("; ") || "no reason given"}).`);
}

// PHIS's CSV import does not say which batch it made, so a run compares the batch list before and after its files. A batch that
// is new and holds values of this provenance in this experiment is the run's own; one an import by someone else made in the
// meantime is not. The newest 500 batches are looked at.
export const batchUris = async () => ((await authedGet("/core/data/batch_history?page_size=500")).result as unknown as { uri: string }[]).map((h) => String(h.uri));
export async function newBatches(before: Set<string>, provenance: string, experiment: string) {
  const enc = encodeURIComponent;
  const fresh = (await batchUris()).filter((u) => !before.has(u));
  const counted = await Promise.all(fresh.map(async (batch) => ({ batch, count: await countValues(`provenances=${enc(provenance)}&experiments=${enc(experiment)}&batch_uri=${enc(batch)}`) })));
  return counted.filter((b) => b.count);
}
