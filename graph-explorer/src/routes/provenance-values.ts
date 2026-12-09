import { OpenSilexError, authedDelete, authedGet, authedGetOne, authedPost, compactUri, respondOpenSilexErrors } from "../opensilex.ts";
import type { RouteHandler } from "../http.ts";
import { countValues } from "./experiment-delete.ts";

// A provenance is shared by experiments and institutions, so its values are only ever deleted for one experiment,
// or for one import (PHIS's "batch") in one experiment.

const enc = encodeURIComponent;
type History = { uri: string; issued?: string; documentUri?: string };

export async function inFours<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += 4) out.push(...(await Promise.all(items.slice(i, i + 4).map(fn))));
  return out;
}

// The imports holding values of this provenance, each with the experiment it wrote to (read off one of its values).
// ponytail: one search per batch history, newest 500 only as PHIS pages them; page through them if there are ever more.
async function importsOf(prov: string) {
  const histories = (await authedGet("/core/data/batch_history?page_size=500")).result as unknown as History[];
  const found = await inFours(histories, async (h) => {
    const rows = (await authedPost(`/core/data/search?provenances=${enc(prov)}&batch_uri=${enc(h.uri)}&page_size=1`, [])).result as unknown as { provenance?: { experiments?: string[] } }[];
    const experiment = rows[0]?.provenance?.experiments?.[0];
    return experiment ? { batch: h.uri, issued: String(h.issued ?? ""), experiment: await compactUri(experiment) } : null;
  });
  return found.filter((f) => f !== null);
}

export const inExperiment = (prov: string, experiment: string, batch?: string) =>
  countValues(`provenances=${enc(prov)}&experiments=${enc(experiment)}${batch ? `&batch_uri=${enc(batch)}` : ""}`);

async function list(prov: string) {
  const total = await countValues(`provenances=${enc(prov)}`);
  if (!total) return { total, experiments: [] };
  const all = (await authedGet("/core/experiments?page_size=1000")).result;
  // ponytail: one count per experiment; use a PHIS aggregate if experiments reach the hundreds.
  const counted = (await inFours(all, async (e) => ({ experiment: e.uri, name: String(e.name ?? e.uri), count: await inExperiment(prov, e.uri) }))).filter((e) => e.count);
  const imports = await importsOf(prov);
  const experiments = [];
  for (const e of counted) {
    const id = await compactUri(e.experiment);
    const own = await inFours(imports.filter((i) => i.experiment === id), async (i) => ({ batch: i.batch, issued: i.issued, count: await inExperiment(prov, e.experiment, i.batch) }));
    experiments.push({ ...e, imports: own.filter((i) => i.count) });
  }
  return { total, experiments };
}

// An import's stored file, read before its values go: a delete by batch_uri can take the history (which names the file) with it.
const documentOf = (batch: string) => authedGetOne(`/core/data/batch_history/${enc(batch)}`).then((r) => (r.result.documentUri ? String(r.result.documentUri) : undefined), (err) => {
  console.error(`reading the history of import ${batch} failed, so a stored file of it would be left behind:`, err);
  return undefined;
});

// An import's stored file and history go once nothing at all is left of it. The values are already deleted by now,
// so a failure here is only logged (PHIS answered 500 once on a history delete).
async function tidyImport(batch: string, documentUri: string | undefined) {
  try {
    if (await countValues(`batch_uri=${enc(batch)}`)) return;
    if (documentUri) await authedDelete(`/core/documents/${enc(documentUri)}`);
    // phis-test dropped the history itself on DELETE /core/data?...&batch_uri= (2026-12-04); only one still there is deleted.
    const there = await authedGetOne(`/core/data/batch_history/${enc(batch)}`).then(() => true, () => false);
    if (there) await authedDelete(`/core/data/batch_history/${enc(batch)}`);
  } catch (err) {
    console.error(`cleaning up import ${batch} failed:`, err);
  }
}

// `expected` is the count the user confirmed: if PHIS now holds another number, nothing is deleted.
async function remove(prov: string, experiment: string, batch: string | null, expected: number) {
  // Which imports these are has to be read before their values are gone.
  const id = await compactUri(experiment);
  const batches = batch ? [batch] : (await importsOf(prov)).filter((i) => i.experiment === id).map((i) => i.batch);
  const documents = await inFours(batches, documentOf);
  // Counted last, right before the delete. With nothing there, no delete is sent at all.
  const deleted = await inExperiment(prov, experiment, batch ?? undefined);
  if (!deleted) return { deleted };
  if (deleted !== expected) throw new OpenSilexError(409, `The values changed since you were asked: there are now ${deleted.toLocaleString("en")}, not ${expected.toLocaleString("en")}. Nothing was deleted; look again.`);
  await authedDelete(`/core/data?experiment=${enc(experiment)}&provenance=${enc(prov)}${batch ? `&batch_uri=${enc(batch)}` : ""}`);
  for (const [i, b] of batches.entries()) await tidyImport(b, documents[i]);
  return { deleted };
}

// GET    /api/provenance-values?id=<prov>                                -> its values per experiment and import
// DELETE /api/provenance-values?id=<prov>&experiment=<exp>[&batch=<uri>]&expected=<n> -> deletes that experiment's (or that import's)
export const handleProvenanceValues: RouteHandler = async (req, res, { pathname, searchParams }) => {
  if (pathname !== "/api/provenance-values" || (req.method !== "GET" && req.method !== "DELETE")) return false;
  const id = searchParams.get("id"), experiment = searchParams.get("experiment"), batch = searchParams.get("batch");
  // A batch that is named but empty is refused: dropping it would delete the whole experiment's values instead.
  const expected = searchParams.get("expected") ?? "";
  const missing = !id ? "id is required"
    : req.method !== "DELETE" ? null
    : !experiment || batch === "" ? "experiment (and batch, when given) can't be empty"
    : !/^\d+$/.test(expected) ? "expected (the number of values you were shown) is required"
    : null;
  if (missing) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: missing }));
    return true;
  }
  await respondOpenSilexErrors(res, async () => {
    const body = JSON.stringify(req.method === "GET" ? await list(id!) : await remove(id!, experiment!, batch, Number(expected)));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(body);
  });
  return true;
};
