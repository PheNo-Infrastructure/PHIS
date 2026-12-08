// PlantEye 3D scans: reading them, making the viewing copy and picture, and THE layout rule (file name -> scanned
// object, unit_id -> plant). Nothing else knows the layout: change it here when scans are laid out differently.
// Plain JS shared by the page (inlined) and the tests, like chart-math.js.

const PLY_SIZES = { char: 1, uchar: 1, short: 2, ushort: 2, int: 4, uint: 4, float: 4, double: 8 };

export function parsePly(bytes) {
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

// One part per unit_id (a position under the scanner), lowest id first.
export function splitByUnit(p) {
  const count = new Map();
  for (let i = 0; i < p.n; i++) count.set(p.unit[i], (count.get(p.unit[i]) ?? 0) + 1);
  return [...count.keys()].sort((a, b) => a - b).map((u) => {
    const n = count.get(u);
    const part = { n, xyz: new Float32Array(n * 3), rgb: new Uint8Array(n * 3), ndvi: new Uint8Array(n), unit: new Int32Array(n).fill(u) };
    for (let i = 0, k = 0; i < p.n; i++) {
      if (p.unit[i] !== u) continue;
      part.xyz.set(p.xyz.subarray(i * 3, i * 3 + 3), k * 3);
      part.rgb.set(p.rgb.subarray(i * 3, i * 3 + 3), k * 3);
      part.ndvi[k++] = p.ndvi[i];
    }
    return part;
  });
}

function scanBounds(xyz) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < xyz.length; i++) { const j = i % 3; if (xyz[i] < lo[j]) lo[j] = xyz[i]; if (xyz[i] > hi[j]) hi[j] = xyz[i]; }
  return { lo, hi };
}

// 16 bytes a point: x y z (float32, around the middle), r g b ndvi.
export function viewingCopy(p) {
  const out = new Uint8Array(p.n * 16), v = new DataView(out.buffer);
  const { lo, hi } = scanBounds(p.xyz), mid = lo.map((x, j) => (x + hi[j]) / 2);
  for (let i = 0; i < p.n; i++) {
    for (let j = 0; j < 3; j++) { v.setFloat32(i * 16 + j * 4, p.xyz[i * 3 + j] - mid[j], true); out[i * 16 + 12 + j] = p.rgb[i * 3 + j]; }
    out[i * 16 + 15] = p.ndvi[i];
  }
  return out;
}

// Seen from above (z is up), the highest point winning each pixel; long side `size` pixels.
export function topView(p, size = 1200) {
  const { lo, hi } = scanBounds(p.xyz);
  const dx = hi[0] - lo[0], dy = hi[1] - lo[1], s = (size - 2) / (Math.max(dx, dy) || 1);
  const width = Math.round(dx * s) + 2, height = Math.round(dy * s) + 2;
  const rgba = new Uint8ClampedArray(width * height * 4).fill(20);
  for (let k = 3; k < rgba.length; k += 4) rgba[k] = 255;
  const top = new Float32Array(width * height).fill(-Infinity);
  for (let i = 0; i < p.n; i++) {
    const px = Math.floor((p.xyz[i * 3] - lo[0]) * s), py = Math.floor((hi[1] - p.xyz[i * 3 + 1]) * s), z = p.xyz[i * 3 + 2];
    for (let d = 0; d < 4; d++) {
      const k = (py + (d >> 1)) * width + px + (d & 1);
      if (z > top[k]) { top[k] = z; rgba[k * 4] = p.rgb[i * 3]; rgba[k * 4 + 1] = p.rgb[i * 3 + 1]; rgba[k * 4 + 2] = p.rgb[i * 3 + 2]; }
    }
  }
  return { width, height, rgba };
}

// The files of a .tar.gz, one at a time, so a large archive is never held whole.
export async function* untar(stream) {
  const reader = stream.pipeThrough(new DecompressionStream("gzip")).getReader();
  const queue = [];
  let have = 0;
  const take = async (n) => {
    while (have < n) {
      const { value, done } = await reader.read();
      if (done) return null;
      queue.push(value); have += value.length;
    }
    const out = new Uint8Array(n);
    for (let o = 0; o < n;) {
      const part = queue[0].subarray(0, n - o);
      out.set(part, o); o += part.length;
      if (part.length === queue[0].length) queue.shift(); else queue[0] = queue[0].subarray(part.length);
    }
    have -= n;
    return out;
  };
  const text = (b) => new TextDecoder().decode(b).split("\0")[0];
  for (;;) {
    const h = await take(512);
    if (!h || !h[0]) return;
    const size = parseInt(text(h.subarray(124, 136)).trim(), 8) || 0;
    const prefix = text(h.subarray(345, 500));
    const name = (prefix ? `${prefix}/` : "") + text(h.subarray(0, 100));
    const body = await take(Math.ceil(size / 512) * 512);
    if (!body) throw new Error("the archive ends in the middle of a file");
    if (h[156] === 0 || h[156] === 48) yield { name, bytes: body.subarray(0, size) }; // plain files only
  }
}

// ---- the layout rule ----

// "3_20260108T114638_full.ply" (scanner time in UTC) -> block 3 at that moment.
export function scanName(path) {
  const m = /(?:^|\/)((\d+)_(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d))_full\.ply$/i.exec(path);
  return m ? { scan: m[1], block: Number(m[2]), date: `${m[3]}-${m[4]}-${m[5]}T${m[6]}:${m[7]}:${m[8]}Z` } : null;
}

// The one object that holds others and whose name ends in that number; none or several -> the user chooses.
export function suggestTarget(block, objects) {
  const parents = new Set(objects.map((o) => o.parent));
  const hits = objects.filter((o) => parents.has(o.id) && Number(/(\d+)\s*$/.exec(o.name)?.[1]) === block);
  return hits.length === 1 ? hits[0].id : null;
}

export const plantsOf = (target, objects) =>
  objects.filter((o) => o.parent === target).sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));

// ---- the instrument's ZIP: its scan archives are read here, only the rest goes to the server ----

const SCAN_ARCHIVE = /\.(tar\.gz|tgz)$/i;

// -> null when the ZIP holds no scan archive, else { sheets: Blob (a ZIP of the other files), archives: [() => stream] }.
// Entries are copied as they are (still compressed), so the server reads the same files it always did.
export async function splitZip(blob) {
  const tail = new Uint8Array(await blob.slice(Math.max(0, blob.size - 65558)).arrayBuffer());
  let end = tail.length - 22;
  while (end >= 0 && !(tail[end] === 0x50 && tail[end + 1] === 0x4b && tail[end + 2] === 5 && tail[end + 3] === 6)) end--;
  if (end < 0) return null; // not a ZIP: the server says so
  const e = new DataView(tail.buffer, end);
  const count = e.getUint16(10, true), size = e.getUint32(12, true), offset = e.getUint32(16, true);
  // ponytail: no ZIP64 (over 4 GB); read its records here if an instrument export ever gets that big.
  if (offset === 0xffffffff || count === 0xffff) return null;
  const dir = new Uint8Array(await blob.slice(offset, offset + size).arrayBuffer());
  const view = new DataView(dir.buffer);
  const entries = [];
  for (let p = 0, i = 0; i < count; i++) {
    const nameLen = view.getUint16(p + 28, true);
    const name = new TextDecoder().decode(dir.subarray(p + 46, p + 46 + nameLen));
    entries.push({ name, record: dir.slice(p, p + 46 + nameLen), method: view.getUint16(p + 10, true), size: view.getUint32(p + 20, true), at: view.getUint32(p + 42, true) });
    p += 46 + nameLen + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
  }
  if (!entries.some((x) => SCAN_ARCHIVE.test(x.name))) return null;
  const data = async (x) => {
    const h = new DataView(await blob.slice(x.at, x.at + 30).arrayBuffer());
    const start = x.at + 30 + h.getUint16(26, true) + h.getUint16(28, true);
    return blob.slice(start, start + x.size);
  };
  const archives = [], parts = [], records = [];
  let written = 0;
  for (const x of entries) {
    if (SCAN_ARCHIVE.test(x.name)) {
      const body = await data(x);
      archives.push(() => (x.method === 8 ? body.stream().pipeThrough(new DecompressionStream("deflate-raw")) : body.stream()));
      continue;
    }
    if (/(^|\/)sha256\.txt$/i.test(x.name) || x.name.endsWith("/")) continue; // the archive's checksum, and folders
    const record = x.record.slice(), r = new DataView(record.buffer);
    r.setUint16(8, r.getUint16(8, true) & ~8, true); // sizes are in the header, not after the data
    r.setUint16(30, 0, true); r.setUint16(32, 0, true); r.setUint32(42, written, true);
    const local = new Uint8Array(30 + record.length - 46), l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true); l.setUint16(4, 20, true);
    local.set(record.subarray(8, 28), 6); // flags, method, time, date, crc, sizes
    l.setUint16(26, record.length - 46, true);
    local.set(record.subarray(46), 30);
    const body = await data(x);
    parts.push(local, body); records.push(record);
    written += local.length + x.size;
  }
  const dirSize = records.reduce((n, r) => n + r.length, 0);
  const tailRecord = new Uint8Array(22), t = new DataView(tailRecord.buffer);
  t.setUint32(0, 0x06054b50, true); t.setUint16(8, records.length, true); t.setUint16(10, records.length, true);
  t.setUint32(12, dirSize, true); t.setUint32(16, written, true);
  return { sheets: new Blob([...parts, ...records, tailRecord], { type: "application/zip" }), archives };
}
