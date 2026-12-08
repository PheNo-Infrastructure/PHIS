// Raw files in PHIS, for every instrument: PHIS data files under the instrument's raw provenance (plugin.rawProvenance).
// The one place they are listed, matched against what is already there, and stored.
import { authedGet, authedPostForm, compactUri, escapeRegex } from "./opensilex.ts";
import { createGeneralProvenance } from "./import/measurements.ts";
import { instrumentPlugins, type InstrumentPlugin } from "./import/plugins.ts";

const enc = encodeURIComponent;
export type DataFile = { uri: string; filename: string; date: string; target: string; rdf_type?: string; provenance: { uri: string; experiments?: string[] }; metadata?: Record<string, string> };

export async function dataFiles(query: string): Promise<DataFile[]> {
  const out: DataFile[] = [];
  for (let page = 0; ; page++) {
    const rows = (await authedGet(`/core/datafiles?${query}&page=${page}&page_size=500`)).result as unknown as DataFile[];
    out.push(...rows);
    if (rows.length < 500) return out;
  }
}

export async function rawProvenance(plugin: InstrumentPlugin, create: boolean): Promise<string | null> {
  const name = plugin.rawProvenance!;
  const hit = (await authedGet(`/core/provenances?name=${enc(`^${escapeRegex(name)}$`)}&page_size=5`)).result.find((p) => p.name === name);
  if (hit) return String(hit.uri);
  return create ? createGeneralProvenance(name, plugin.label) : null;
}

// Only what an instrument stored: other data files a query happens to match are never listed or deleted here.
export async function rawFiles(query: string): Promise<DataFile[]> {
  const ours = new Set<string>();
  for (const plugin of await instrumentPlugins()) {
    const uri = plugin.rawProvenance && (await rawProvenance(plugin, false));
    if (uri) ours.add(await compactUri(uri));
  }
  if (!ours.size) return [];
  const out: DataFile[] = [];
  for (const f of await dataFiles(query)) if (ours.has(await compactUri(f.provenance.uri))) out.push(f);
  return out;
}

export async function storeRawFile(file: { provenance: string; experiment: string; target: string; date: string; filename: string; metadata: Record<string, string>; bytes: Uint8Array }): Promise<string> {
  const form = new FormData();
  form.append("description", JSON.stringify({
    rdf_type: /\.(jpe?g|png)$/i.test(file.filename) ? "vocabulary:Image" : "vocabulary:Datafile", // PHIS shows images itself
    date: file.date, target: file.target,
    provenance: { uri: file.provenance, experiments: [file.experiment] },
    metadata: file.metadata,
  }));
  form.append("file", new Blob([file.bytes as BlobPart]), file.filename);
  return String([(await authedPostForm("/core/datafiles", form)).result].flat()[0]);
}
