// Instrument plugins: one file per instrument in ./instruments/, found automatically — adding an
// instrument means adding one file. A plugin only translates its files into PHIS concepts
// (TrialData); matching against PHIS, the reviewable plan and the writes are shared (plan.ts), so
// every instrument imports the same way.
import { readdirSync } from "node:fs";

export type Files = Map<string, Buffer>; // path inside the upload -> bytes

// What an instrument's files say about a trial, in PHIS's terms. Names only — never PHIS uris:
// resolving names against PHIS is the shared engine's job.
export type TrialData = {
  experiment: { name: string; startDate: string }; // startDate: YYYY-MM-DD
  // One per scientific object. `factors`: factor name -> level name. `parent`: the name of another
  // object here it is part of (a plant's block); `place`: where it stands, in words ("Block 1, column 3") — PHIS records it
  // as a Move of the object to the facility the instrument stands in, with this text as the position (see places.ts).
  objects: { name: string; rdfType: string; germplasm?: string; factors: Record<string, string>; parent?: string; place?: string }[];
  // Germplasm name -> its code in the files (TraitFinder's G_alias: Olve -> G5). A name the files give
  // two codes is left out and warned about.
  germplasmCodes?: Record<string, string>;
  // What the files measure: a variable's parts by name, its unit by symbol ("" = none).
  variables?: { name: string; entity: string; characteristic: string; method: string; unit: string; description?: string }[];
  // Variables that belong together (a histogram's bins), by variable name, in display order.
  variableGroups?: { name: string; variables: string[] }[];
  // Measured values as the files have them: object and variable by name, `date` local time
  // (YYYY-MM-DDTHH:mm:ss) in `timezone`, `value` the raw text — checking it is the engine's job.
  measurements?: { object: string; variable: string; date: string; value: string; metadata?: Record<string, string> }[];
  timezone?: string; // IANA, e.g. Europe/Oslo
  // Raw files in the upload: which object each is of, and when (local time in `timezone`, like the measurements).
  rawFiles?: { path: string; object: string; date: string; metadata?: Record<string, string> }[];
  source?: string; // the instrument, for the provenance: "TraitFinder"
  provenance?: string; // the general provenance its values go under ("PlantEye_Parameters"); default "<source>_Parameters"
  // Things the user must see before anything is written (e.g. the files disagree).
  warnings: string[];
};

// Raw files (what the instrument recorded, kept in PHIS beside the values) reach PHIS one of two ways:
//   - small ones come in the upload: parse() lists them in TrialData.rawFiles and the import stores them;
//   - large ones are read in the browser: instruments/<key>.raw.js pushes a reader onto RAW_READERS with
//     { instrument: <key>, file: RegExp, info(path) -> { scan, group, date } | null, badName, group, part (words for the page),
//       parse(bytes) -> point cloud (raw/pointcloud.js), suggestTarget(group, objects), partsOf(target, objects) }.
//     ponytail: the browser path draws point clouds only; another kind of large file needs its own view and picture.
// Either way they go under the plugin's rawProvenance, through raw-files.ts.
export type InstrumentPlugin = {
  key: string;
  label: string;
  rawProvenance?: string;
  detect(files: Files): boolean;
  parse(files: Files): TrialData;
};

let plugins: InstrumentPlugin[] | null = null;
export async function instrumentPlugins(): Promise<InstrumentPlugin[]> {
  if (!plugins) {
    const dir = new URL("./instruments/", import.meta.url);
    const names = readdirSync(dir).filter((f) => f.endsWith(".ts")).sort();
    plugins = await Promise.all(names.map(async (f) => (await import(new URL(f, dir).href)).default as InstrumentPlugin));
  }
  return plugins;
}
