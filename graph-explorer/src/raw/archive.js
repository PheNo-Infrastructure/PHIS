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

// ---- ZIP, read and written in the browser; entries are copied as they are (still compressed) ----

// -> [{ name, method, size, usize, crc, data() }] or null when this is not a ZIP this can read.
// ponytail: no ZIP64 (over 4 GB); read its records here if an instrument export ever gets that big.
async function zipEntries(blob) {
  const tail = new Uint8Array(await blob.slice(Math.max(0, blob.size - 65558)).arrayBuffer());
  let end = tail.length - 22;
  while (end >= 0 && !(tail[end] === 0x50 && tail[end + 1] === 0x4b && tail[end + 2] === 5 && tail[end + 3] === 6)) end--;
  if (end < 0) return null;
  const e = new DataView(tail.buffer, end);
  const count = e.getUint16(10, true), size = e.getUint32(12, true), offset = e.getUint32(16, true);
  if (offset === 0xffffffff || count === 0xffff) return null;
  const dir = new Uint8Array(await blob.slice(offset, offset + size).arrayBuffer());
  const view = new DataView(dir.buffer);
  const entries = [];
  for (let p = 0, i = 0; i < count; i++) {
    const nameLen = view.getUint16(p + 28, true), at = view.getUint32(p + 42, true), stored = view.getUint32(p + 20, true);
    entries.push({
      name: new TextDecoder().decode(dir.subarray(p + 46, p + 46 + nameLen)).replaceAll("\\", "/"),
      method: view.getUint16(p + 10, true), crc: view.getUint32(p + 16, true), size: stored, usize: view.getUint32(p + 24, true),
      data: async () => {
        const h = new DataView(await blob.slice(at, at + 30).arrayBuffer());
        const start = at + 30 + h.getUint16(26, true) + h.getUint16(28, true);
        return blob.slice(start, start + stored);
      },
    });
    p += 46 + nameLen + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
  }
  return entries;
}

// A ZIP of entries { name, method, crc, size, usize, body }, body being the bytes as stored.
function zipOf(entries) {
  const parts = [], records = [];
  let written = 0;
  for (const x of entries) {
    const name = new TextEncoder().encode(x.name);
    const local = new Uint8Array(30 + name.length), l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true); l.setUint16(4, 20, true); l.setUint16(6, 0x800, true); l.setUint16(8, x.method, true);
    l.setUint32(14, x.crc ?? 0, true); l.setUint32(18, x.size, true); l.setUint32(22, x.usize, true); l.setUint16(26, name.length, true);
    local.set(name, 30);
    const record = new Uint8Array(46 + name.length), r = new DataView(record.buffer);
    r.setUint32(0, 0x02014b50, true); r.setUint16(4, 20, true);
    record.set(local.subarray(4, 30), 6); // version, flags, method, time, date, crc, sizes, name length
    r.setUint32(42, written, true);
    record.set(name, 46);
    parts.push(local, x.body); records.push(record);
    written += local.length + x.size;
  }
  const dirSize = records.reduce((n, r) => n + r.length, 0);
  const end = new Uint8Array(22), t = new DataView(end.buffer);
  t.setUint32(0, 0x06054b50, true); t.setUint16(8, records.length, true); t.setUint16(10, records.length, true);
  t.setUint32(12, dirSize, true); t.setUint32(16, written, true);
  return new Blob([...parts, ...records, end], { type: "application/zip" });
}

const unpacked = (body, method) => (method === 8 ? body.stream().pipeThrough(new DecompressionStream("deflate-raw")) : body.stream());

// ---- the instrument's ZIP: its scan archives are read here, only the rest goes to the server ----

const SCAN_ARCHIVE = /\.(tar\.gz|tgz)$/i;

// -> null when the ZIP holds no scan archive, else { sheets: Blob (a ZIP of the other files), archives: [() => stream] }.
export async function splitZip(blob) {
  const entries = await zipEntries(blob); // not a ZIP: the server says so
  if (!entries?.some((x) => SCAN_ARCHIVE.test(x.name))) return null;
  const archives = [], rest = [];
  for (const x of entries) {
    if (SCAN_ARCHIVE.test(x.name)) {
      const body = await x.data();
      archives.push(() => unpacked(body, x.method));
    } else if (!/(^|\/)sha256\.txt$/i.test(x.name) && !x.name.endsWith("/")) rest.push({ ...x, body: await x.data() }); // not the archive's checksum, nor folders
  }
  return { sheets: zipOf(rest), archives };
}

// ---- whatever was dropped: files, folders, a ZIP inside a ZIP -> one file for the import ----

const CLUTTER = /(^|\/)(__MACOSX\/|\._|~\$|\.DS_Store$|Thumbs\.db$)/;

// items: [{ path, file }], path as inside the dropped folder. -> { file, opened: the inner ZIPs that were read }.
// What the import already reads (one CSV, one .tar.gz, one ZIP without ZIPs in it) is passed on untouched.
export async function gather(items) {
  const lone = items.length === 1 && !items[0].path.includes("/") ? items[0].file : null;
  if (lone) {
    const inside = /\.zip$/i.test(lone.name) ? await zipEntries(lone) : null;
    if (!inside?.some((x) => /\.zip$/i.test(x.name) && !CLUTTER.test(x.name))) return { file: lone, opened: [] };
  }
  const entries = [], opened = [];
  const add = async (path, blob, depth) => {
    const inside = /\.zip$/i.test(path) && depth < 4 ? await zipEntries(blob) : null;
    if (!inside) { entries.push({ name: path, method: 0, size: blob.size, usize: blob.size, body: blob }); return; }
    if (blob !== lone) opened.push(path.split("/").pop());
    const prefix = blob === lone ? "" : `${path.replace(/\.zip$/i, "")}/`;
    for (const x of inside) {
      if (x.name.endsWith("/") || CLUTTER.test(x.name)) continue;
      const body = await x.data();
      if (/\.zip$/i.test(x.name)) await add(prefix + x.name, await new Response(unpacked(body, x.method)).blob(), depth + 1);
      else entries.push({ ...x, name: prefix + x.name, body });
    }
  };
  for (const { path, file } of items) if (!CLUTTER.test(path)) await add(path, file, 0);
  const archives = entries.filter((x) => SCAN_ARCHIVE.test(x.name));
  if (archives.length === 1 && !entries.some((x) => /\.csv$/i.test(x.name))) { // scans on their own
    const x = archives[0];
    return { file: new File([await new Response(unpacked(x.body, x.method)).blob()], x.name.split("/").pop()), opened };
  }
  const name = opened.length === 1 ? opened[0] : lone?.name ?? `${items[0]?.path.split("/")[0].replace(/\.[^.]*$/, "") || "dropped files"}.zip`;
  return { file: new File([zipOf(entries)], name, { type: "application/zip" }), opened };
}

// The files of a drop, folders walked. Call it inside the drop event: the browser forgets the entries afterwards.
export function droppedItems(transfer) {
  const roots = [...(transfer.items ?? [])].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!roots.some((r) => r.isDirectory)) return Promise.resolve([...transfer.files].map((file) => ({ path: file.name, file })));
  const walk = async (entry) => {
    if (entry.isFile) return [{ path: entry.fullPath.replace(/^\//, ""), file: await new Promise((ok, no) => entry.file(ok, no)) }];
    const reader = entry.createReader(), found = [];
    for (let batch; (batch = await new Promise((ok, no) => reader.readEntries(ok, no))).length;) found.push(...batch); // it answers 100 at a time
    return (await Promise.all(found.map(walk))).flat();
  };
  return Promise.all(roots.map(walk)).then((all) => all.flat());
}
