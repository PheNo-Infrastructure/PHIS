// PlantEye's raw 3D scans (the other half of hortcontrol.ts), read in the browser because the archive is too big to send whole.
// THE layout rule lives here and nowhere else: file name -> scanned object, unit_id -> plant. A new 3D scanner gets a file like
// this one; see RAW_READERS in plugins.ts for what it has to provide.
{
  const PLY_SIZES = { char: 1, uchar: 1, short: 2, ushort: 2, int: 4, uint: 4, float: 4, double: 8 };

  function parsePly(bytes) {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 65536));
    const end = head.indexOf("end_header\n");
    let n = 0, stride = 0, inVertex = false;
    const at = {};
    for (const line of head.slice(0, end).split("\n")) {
      const [a, b, c] = line.trim().split(" ");
      if (a === "element") { inVertex = b === "vertex"; if (inVertex) n = Number(c); }
      else if (a === "property" && inVertex) { at[c] = stride; stride += PLY_SIZES[b]; }
    }
    const start = end + 11;
    if (end < 0 || !head.includes("format binary_little_endian") || !n || ["x", "y", "z", "red", "green", "blue", "ndvi", "unit_id"].some((k) => at[k] === undefined) || bytes.length < start + n * stride)
      throw new Error("not a PlantEye scan (binary PLY with colour, NDVI and unit_id)");
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const xyz = new Float32Array(n * 3), rgb = new Uint8Array(n * 3), ndvi = new Uint8Array(n), unit = new Int32Array(n);
    // The camera's colours are nearly black: brightened for looking at (gamma 0.5). The PLY itself is stored untouched.
    const bright = Uint8Array.from({ length: 256 }, (_, i) => Math.round(255 * Math.sqrt(i / 255)));
    for (let i = 0; i < n; i++) {
      const o = start + i * stride;
      xyz[i * 3] = v.getFloat32(o + at.x, true); xyz[i * 3 + 1] = v.getFloat32(o + at.y, true); xyz[i * 3 + 2] = v.getFloat32(o + at.z, true);
      rgb[i * 3] = bright[bytes[o + at.red]]; rgb[i * 3 + 1] = bright[bytes[o + at.green]]; rgb[i * 3 + 2] = bright[bytes[o + at.blue]];
      ndvi[i] = Math.round(Math.min(1, Math.max(0, v.getFloat32(o + at.ndvi, true))) * 255) || 0;
      unit[i] = v.getInt32(o + at.unit_id, true);
    }
    return { n, xyz, rgb, ndvi, unit };
  }

  // "3_20260108T114638_full.ply" (scanner time in UTC) -> block 3 at that moment.
  function scanName(path) {
    const m = /(?:^|\/)((\d+)_(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d))_full\.ply$/i.exec(path);
    return m ? { scan: m[1], group: Number(m[2]), date: `${m[3]}-${m[4]}-${m[5]}T${m[6]}:${m[7]}:${m[8]}Z` } : null;
  }

  // The one object that holds others and whose name ends in that number; none or several -> the user chooses.
  function suggestTarget(block, objects) {
    const parents = new Set(objects.map((o) => o.parent));
    const hits = objects.filter((o) => parents.has(o.id) && Number(/(\d+)\s*$/.exec(o.name)?.[1]) === block);
    return hits.length === 1 ? hits[0].id : null;
  }

  const plantsOf = (target, objects) =>
    objects.filter((o) => o.parent === target).sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));

  (globalThis.RAW_READERS ??= []).push({
    instrument: "hortcontrol", // the plugin's key: whose provenance the scans go under
    file: /\.ply$/i,
    info: scanName,
    badName: "the name isn't <block>_<date>T<time>_full.ply",
    group: "Block", part: "plant",
    parse: parsePly,
    suggestTarget,
    partsOf: plantsOf,
  });
}
