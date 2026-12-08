// Instrument exports, read in the browser: a .tar.gz one file at a time, and a ZIP split into what stays and what is sent.
// Plain JS shared by the page (inlined) and the tests.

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
