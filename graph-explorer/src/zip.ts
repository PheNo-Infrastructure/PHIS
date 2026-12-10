// A zip written as it goes (for downloads streamed to the browser): each file stored as it is, no compression (scans
// hardly shrink), with its CRC and sizes in its header, the central directory at the end. Plain zip, not zip64: under
// 4 GiB and 65,535 files in all, which the caller keeps to. Names are UTF-8 (flag bit 11).
import { crc32 } from "node:zlib";

export function zipWriter(write: (bytes: Uint8Array) => void) {
  const central: Buffer[] = [];
  let bytes = 0, count = 0;
  const out = (b: Buffer) => { write(b); bytes += b.length; };
  // DOS time and date of now: unzippers show it as the file's date
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  return {
    get bytes() { return bytes; },
    get count() { return count; },
    add(name: string, data: Uint8Array) {
      const n = Buffer.from(name, "utf8"), crc = crc32(data), at = bytes;
      // the plain zip format's own limits: past them the zip would be broken, so refuse instead
      if (count >= 65535 || n.length > 65535 || at + 30 + n.length + data.length >= 2 ** 32) throw new Error("past the zip format's limits");
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
      local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26); local.writeUInt16LE(0, 28);
      out(local); out(n); out(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(0, 10);
      c.writeUInt16LE(time, 12); c.writeUInt16LE(date, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24);
      c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
      central.push(c, n);
      count++;
    },
    end() {
      const at = bytes, dir = Buffer.concat(central), e = Buffer.alloc(22);
      out(dir);
      e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(count, 8); e.writeUInt16LE(count, 10); e.writeUInt32LE(dir.length, 12); e.writeUInt32LE(at, 16);
      out(e);
    },
  };
}
