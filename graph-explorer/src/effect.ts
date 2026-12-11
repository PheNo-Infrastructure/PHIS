// Which variable differs most between an experiment's levels of its first factor: the Overview's chart starts on it.
// The score is eta squared (the share of the plants' spread that the level explains) on the last scan where every
// level has two plants with a value. A hint for where to look, not a significance test. Read-only.
import { experimentStructure } from "./experiment-structure.ts";
import { experimentOverview } from "./routes/experiment-overview.ts";
import { accountKey } from "./session.ts";
import type { RouteHandler } from "./http.ts";
import { respondOpenSilexErrors } from "./opensilex.ts";

// groups = each level's values on one scan. null when a level has fewer than two, or the values do not vary.
export function etaSquared(groups: number[][]): number | null {
  if (groups.length < 2 || groups.some((g) => g.length < 2)) return null;
  const all = groups.flat();
  const mean = all.reduce((a, b) => a + b, 0) / all.length;
  const total = all.reduce((a, b) => a + (b - mean) ** 2, 0);
  if (!total) return null;
  const between = groups.reduce((sum, g) => { const m = g.reduce((a, b) => a + b, 0) / g.length; return sum + g.length * (m - mean) ** 2; }, 0);
  return between / total;
}

const path = (id: string) => id.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\//i, "");
type Plants = { id: string; values: ({ v: number } | null)[] }[];

// The last scan on which every level has a score, or null.
export function effectOf(levels: Set<string>[], plants: Plants, nCols: number): number | null {
  for (let i = nCols - 1; i >= 0; i--) {
    const score = etaSquared(levels.map((set) => plants.filter((p) => set.has(path(p.id))).map((p) => p.values[i]?.v).filter((x): x is number => typeof x === "number" && Number.isFinite(x))));
    if (score != null) return score;
  }
  return null;
}

const AT_ONCE = 4; // calls to PHIS in flight together: the test instance has a small heap
const TTL = 5 * 60 * 1000;
const cache = new Map<string, { at: number; scores: Promise<Record<string, number | null>> }>();

export async function experimentEffect(experiment: string): Promise<Record<string, number | null>> {
  const key = accountKey(experiment);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.scores;
  const scores = (async () => {
    const st = await experimentStructure(experiment);
    const factor = st.factors.find((f) => f.levels.some((l) => l.plants.length));
    if (!factor) return {};
    const levels = factor.levels.filter((l) => l.plants.length).map((l) => new Set(l.plants.map((p) => path(p.id))));
    const out: Record<string, number | null> = {};
    const todo = st.variables.filter((v) => v.count > 0);
    let next = 0;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      while (next < todo.length) {
        const v = todo[next++];
        try {
          const data = await experimentOverview(experiment, v.id);
          out[v.id] = effectOf(levels, data.plants as unknown as Plants, data.columns.length);
        } catch { out[v.id] = null; }
      }
    }));
    return out;
  })();
  cache.set(key, { at: Date.now(), scores });
  scores.catch(() => cache.delete(key));
  return scores;
}

export const handleExperimentEffect: RouteHandler = async (req, res, { pathname, searchParams }) => {
  if (pathname !== "/api/experiment-effect" || req.method !== "GET") return false;
  const experiment = searchParams.get("experiment");
  if (!experiment) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "experiment is required" }));
    return true;
  }
  await respondOpenSilexErrors(res, async () => {
    const body = JSON.stringify({ scores: await experimentEffect(experiment) });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(body);
  });
  return true;
};
