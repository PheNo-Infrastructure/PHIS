// What an import would write, row by row, for the review's "Inspect" windows. Reads only: it prepares the same way the plan does
// (so the edits, the device choices and PHIS's current content apply) and pages through the result.
import type { Files } from "./plugins.ts";
import type { Edits } from "./edits.ts";
import { prepare } from "./plan.ts";

const PAGE = 200;
export type InspectQuery = { kind: string; q: string; page: number; flag: string; day: string };

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const page = <T>(rows: T[], n: number) => ({ total: rows.length, page: n, size: PAGE, rows: rows.slice(n * PAGE, (n + 1) * PAGE) });
const matches = (q: string, ...texts: (string | undefined)[]) => !q || texts.some((t) => t?.toLowerCase().includes(q));

// What the windows page through: prepared once per upload (the plan's own work, PHIS lookups and all), then kept for a few minutes.
export type Prepared = { prep: Awaited<ReturnType<typeof prepare>>; files: Files };
export const prepareForInspect = async (files: Files, edits: Edits | undefined, sensorDevices: Record<string, string> | undefined): Promise<Prepared> => ({ prep: await prepare(files, edits, sensorDevices), files });

export function inspect({ prep, files }: Prepared, query: InspectQuery) {
  const q = query.q.trim().toLowerCase();
  if (query.kind === "measurements") {
    // A value far from the others of its variable (more than 8 median deviations): a likely sensor error, shown, never removed.
    const byVariable = new Map<string, number[]>();
    for (const v of prep.values) (byVariable.get(v.variable) ?? byVariable.set(v.variable, []).get(v.variable)!).push(v.value);
    const limits = new Map([...byVariable].map(([name, xs]) => { const m = median(xs), mad = median(xs.map((x) => Math.abs(x - m))); return [name, { m, mad }] as const; }));
    const odd = (variable: string, value: number) => { const l = limits.get(variable)!; return l.mad > 0 && Math.abs(value - l.m) / l.mad > 8; };
    const rows = new Map<string, { object: string; date: string; sensor: string; cells: Record<string, number>; flags: string[] }>();
    for (const v of prep.values) {
      const sensor = v.metadata?.sensor ?? "", key = `${v.object}|${v.date}|${sensor}`;
      const row = rows.get(key) ?? rows.set(key, { object: v.object, date: v.date, sensor, cells: {}, flags: [] }).get(key)!;
      row.cells[v.variable] = v.value;
      if (odd(v.variable, v.value)) row.flags.push(v.variable);
    }
    const all = [...rows.values()].sort((a, b) => a.object.localeCompare(b.object, "en", { numeric: true }) || a.date.localeCompare(b.date));
    const days = [...new Set(all.map((r) => r.date.slice(0, 10)))].sort();
    const counts = { values: prep.values.length, leftOut: prep.left.length, outliers: all.reduce((n, r) => n + r.flags.length, 0) };
    if (query.flag === "leftout") return { kind: "leftout", counts, days, ...page(prep.left.filter((r) => matches(q, r.object, r.variable, r.date, r.text) && (!query.day || r.date.startsWith(query.day))), query.page) };
    const shown = all.filter((r) => (!query.day || r.date.startsWith(query.day)) && (query.flag !== "outliers" || r.flags.length) && matches(q, r.object, r.date, ...Object.keys(r.cells)));
    return { kind: "measurements", counts, days, columns: [...byVariable.keys()], ...page(shown, query.page) };
  }
  if (query.kind === "objects") {
    const rows = prep.trial.objects.map((o) => ({
      name: o.name, type: o.rdfType.replace(/^.*[#:]/, ""), parent: o.parent ?? "", germplasm: o.germplasm ?? "", place: o.place ?? "",
      factors: Object.entries(o.factors).map(([f, l]) => `${f}: ${l}`).join(", "),
      status: prep.experiment?.objects.has(o.name) ? "in this experiment" : prep.reused.has(o.name) ? "already in PHIS" : "new",
      uri: prep.experiment?.objects.get(o.name) ?? prep.reused.get(o.name), // the PHIS object it is, so the page can show it
    })).filter((r) => (query.flag === "all" || !query.flag || r.status === query.flag) && matches(q, r.name, r.parent, r.germplasm, r.factors, r.place));
    return { kind: "objects", ...page(rows, query.page) };
  }
  if (query.kind === "variables") {
    const there = new Map(prep.variables.existing.map((v) => [v.name, v.id]));
    const rows = (prep.trial.variables ?? []).map((v) => ({ name: v.name, entity: v.entity, characteristic: v.characteristic, method: v.method, unit: v.unit, status: there.has(v.name) ? "already in PHIS" : "new", uri: there.get(v.name) }))
      .filter((r) => (query.flag === "all" || !query.flag || r.status === query.flag) && matches(q, r.name, r.entity, r.characteristic, r.method, r.unit));
    return { kind: "variables", ...page(rows, query.page) };
  }
  if (query.kind === "rawfiles") {
    const fresh = new Set(prep.newRaw.map((f) => f.path));
    const rows = (prep.trial.rawFiles ?? []).map((f) => {
      const filename = f.path.split("/").pop()!;
      return { path: f.path, filename, object: f.object, date: f.date, kind: /\.(jpe?g|png)$/i.test(filename) ? "photo" : "file", size: files.get(f.path)?.length ?? 0, status: fresh.has(f.path) ? "new" : "already in PHIS" };
    }).filter((r) => (query.flag === "all" || !query.flag || r.status === query.flag) && matches(q, r.filename, r.object));
    return { kind: "rawfiles", ...page(rows, query.page) };
  }
  throw new Error("Unknown listing.");
}
