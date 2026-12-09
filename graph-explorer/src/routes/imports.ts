import { authedGet, authedPost, compactUri, respondOpenSilexErrors } from "../opensilex.ts";
import type { RouteHandler } from "../http.ts";
import { inExperiment, inFours } from "./provenance-values.ts";

const enc = encodeURIComponent;
type History = { uri: string; issued?: string };
type Row = { provenance?: { uri?: string; experiments?: string[] } };

// The imports that wrote measured values, newest first, that this account can see. PHIS lists every import batch to anyone who
// may search data and has no filter of its own, so what an import wrote is read through a data search, which PHIS limits to the
// experiments the account can see: a batch whose values the account cannot see is left out, and so are its date and size.
// ponytail: the newest 40 batches are looked at and 20 shown; page through them if more are imported between two looks.
const LOOK_AT = 40, SHOW = 20;
async function recentImports() {
  const histories = (await authedGet(`/core/data/batch_history?page_size=${LOOK_AT}`)).result as unknown as History[];
  const nameOf = async (url: string) => new Map(await Promise.all((await authedGet(url)).result.map(async (r) => [await compactUri(String(r.uri)), String(r.name ?? r.uri)] as const)));
  const [provenances, experiments] = await Promise.all([nameOf("/core/provenances?page_size=1000"), nameOf("/core/experiments?page_size=1000")]);
  const found = await inFours(histories, async (h) => {
    const row = ((await authedPost(`/core/data/search?batch_uri=${enc(h.uri)}&page_size=1`, [])).result as unknown as Row[])[0];
    const prov = row?.provenance?.uri, exp = row?.provenance?.experiments?.[0];
    if (!prov || !exp) return null;
    const count = await inExperiment(prov, exp, h.uri);
    if (!count) return null;
    const [provId, expId] = await Promise.all([compactUri(prov), compactUri(exp)]);
    return { batch: h.uri, issued: String(h.issued ?? ""), count, provenance: { uri: prov, id: provId, name: provenances.get(provId) ?? provId }, experiment: { uri: exp, id: expId, name: experiments.get(expId) ?? expId } };
  });
  // PHIS's own order is not reliably by date (seen live), so the newest first is made here.
  return found.filter((f) => f !== null).sort((a, b) => b.issued.localeCompare(a.issued)).slice(0, SHOW);
}

// GET /api/imports -> [{ batch, issued, count, provenance: { uri, id, name }, experiment: { uri, id, name } }]
// An import is undone with DELETE /api/provenance-values (provenance, experiment, batch and the count the user was shown).
export const handleImports: RouteHandler = async (req, res, { pathname }) => {
  if (pathname !== "/api/imports" || req.method !== "GET") return false;
  await respondOpenSilexErrors(res, async () => {
    const body = JSON.stringify(await recentImports());
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(body);
  });
  return true;
};
