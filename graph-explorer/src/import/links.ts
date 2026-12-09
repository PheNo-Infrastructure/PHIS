// Objects the user matched by hand to ones already in PHIS (the review's "Match to existing objects"): a file object that is linked joins
// this experiment under the PHIS object's own uri, exactly like an object found standing in the same place, so its values go to that object.
// Checked here so a stale or mistaken link is a plain refusal in the review, never a wrong write.
import { OpenSilexError, authedGetOne, compactUri } from "../opensilex.ts";

export type Linked = { name: string; uri: string; label: string; type: string };

// links: file object name -> uri of the PHIS object. `found` (name -> uri) gets every link, replacing what reuse found by itself.
export async function resolveLinks(links: Record<string, string> | undefined, notThere: { name: string }[], found: Map<string, string>): Promise<Linked[]> {
  const entries = Object.entries(links ?? {});
  if (!entries.length) return [];
  const names = new Set(notThere.map((o) => o.name));
  const seen = new Map<string, string>();
  for (const [name, uri] of entries) {
    if (!names.has(name)) throw new OpenSilexError(400, `"${name}" can't be matched: the file has no such object that this import would add (it may already be in the experiment).`);
    if (seen.has(uri)) throw new OpenSilexError(400, `"${seen.get(uri)}" and "${name}" are matched to the same object in PHIS.`);
    seen.set(uri, name);
  }
  const out = await Promise.all(entries.map(async ([name, uri]) => {
    const r = (await authedGetOne(`/core/scientific_objects/${encodeURIComponent(uri)}`).catch(() => null))?.result;
    if (!r) throw new OpenSilexError(400, `The object matched to "${name}" isn't in PHIS any more (or you can't see it). Choose another.`);
    return { name, uri, label: String(r.name ?? uri), type: (await compactUri(String(r.rdf_type ?? ""))).split(":").pop() ?? "" };
  }));
  for (const l of out) found.set(l.name, l.uri);
  return out;
}
