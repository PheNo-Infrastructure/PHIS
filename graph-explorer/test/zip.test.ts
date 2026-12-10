import { test } from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { zipWriter } from "../src/zip.ts";

// Reads a zip's central directory back: the names, sizes and CRCs an unzipper sees.
function entries(zip: Buffer) {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(eocd + 10), at = zip.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0, p = at; i < count; i++) {
    assert.equal(zip.readUInt32LE(p), 0x02014b50);
    const n = zip.readUInt16LE(p + 28), extra = zip.readUInt16LE(p + 30), note = zip.readUInt16LE(p + 32), local = zip.readUInt32LE(p + 42);
    const name = zip.toString("utf8", p + 46, p + 46 + n), size = zip.readUInt32LE(p + 24), crc = zip.readUInt32LE(p + 16);
    const data = zip.subarray(local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28), local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28) + size);
    out.push({ name, size, crcOk: crc === crc32(data), text: data.toString() });
    p += 46 + n + extra + note;
  }
  return out;
}

test("a zip written as it goes: each file stored with its CRC, names in folders, the directory at the end", async () => {
  const parts: Buffer[] = [];
  const zip = zipWriter((b) => { parts.push(Buffer.from(b)); });
  zip.add("Block 1/2026-01-02 2_a/scan.ply", Buffer.from("ply data"));
  zip.add("Block 1/2026-01-02 2_a/B1-C1.png", Buffer.from("png ø"));
  zip.end();
  const got = entries(Buffer.concat(parts));
  assert.deepEqual(got.map((e) => [e.name, e.size, e.crcOk, e.text]), [["Block 1/2026-01-02 2_a/scan.ply", 8, true, "ply data"], ["Block 1/2026-01-02 2_a/B1-C1.png", 6, true, "png ø"]]);
  assert.equal(zip.bytes, Buffer.concat(parts).length, "it counts what it wrote");
});
