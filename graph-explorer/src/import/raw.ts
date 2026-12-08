// The raw files that come in the upload (TrialData.rawFiles): which are not in PHIS yet. One is the same file when the same
// object already has that name at that time in this experiment.
import { compactUri } from "../opensilex.ts";
import { rawFiles } from "../raw-files.ts";
import { withOffset } from "./data-csv.ts";
import type { TrialData } from "./plugins.ts";

export type NewRawFile = { path: string; object: string; date: string; filename: string; metadata: Record<string, string> };

export async function newRawFiles(trial: TrialData, experiment: { id: string; objects: Map<string, string> } | null): Promise<{ fresh: NewRawFile[]; already: number }> {
  const all = (trial.rawFiles ?? []).map((f) => {
    const filename = f.path.split("/").pop()!;
    return {
      path: f.path, object: f.object, date: withOffset(f.date, trial.timezone ?? "UTC"), filename,
      metadata: { kind: /\.(jpe?g|png)$/i.test(filename) ? "photo" : "file", ...f.metadata },
    };
  });
  if (!all.length || !experiment) return { fresh: all, already: 0 };
  const key = async (target: string, filename: string, date: string) => `${await compactUri(target)}|${filename}|${Date.parse(date)}`;
  const there = new Set(await Promise.all((await rawFiles(`experiments=${encodeURIComponent(experiment.id)}`)).map((f) => key(f.target, f.filename, f.date))));
  const fresh: NewRawFile[] = [];
  for (const f of all) {
    const uri = experiment.objects.get(f.object);
    if (!uri || !there.has(await key(uri, f.filename, f.date))) fresh.push(f);
  }
  return { fresh, already: all.length - fresh.length };
}
