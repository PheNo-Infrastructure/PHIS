import { gzipSync, deflateRawSync, crc32 } from "node:zlib";

// A PlantEye-shaped PLY with only the properties that are read, in an order of its own.
export function ply(points: { x: number; y: number; z: number; unit: number; rgb?: number[]; ndvi?: number }[]) {
  const head = `ply\nformat binary_little_endian 1.0\nelement vertex ${points.length}\nproperty float x\nproperty float y\nproperty float z\n` +
    `property int unit_id\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nproperty float ndvi\nelement face 0\nproperty list uchar int vertex_index\nend_header\n`;
  const body = Buffer.alloc(points.length * 23);
  points.forEach((p, i) => {
    const o = i * 23;
    [p.x, p.y, p.z].forEach((v, j) => body.writeFloatLE(v, o + j * 4));
    body.writeInt32LE(p.unit, o + 12);
    (p.rgb ?? [64, 64, 64]).forEach((v, j) => (body[o + 16 + j] = v));
    body.writeFloatLE(p.ndvi ?? 0.5, o + 19);
  });
  return new Uint8Array(Buffer.concat([Buffer.from(head), body]));
}

export function tarGz(files: Record<string, Uint8Array>) {
  const blocks: Buffer[] = [];
  for (const [name, bytes] of Object.entries(files)) {
    const h = Buffer.alloc(512);
    h.write(name, 0); h.write(bytes.length.toString(8).padStart(11, "0") + " ", 124); h.write("0", 156);
    blocks.push(h, Buffer.from(bytes), Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  return new Uint8Array(gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)])));
}

// A ZIP like an instrument's export; names ending in the given list are deflated, the rest stored.
export function zip(files: Record<string, Uint8Array>, deflate: string[] = []) {
  const locals: Buffer[] = [], records: Buffer[] = [];
  let at = 0;
  for (const [name, bytes] of Object.entries(files)) {
    const method = deflate.includes(name) ? 8 : 0;
    const data = method ? deflateRawSync(bytes) : Buffer.from(bytes);
    const local = Buffer.alloc(30), record = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(method, 8); local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(name.length, 26);
    record.writeUInt32LE(0x02014b50, 0); record.writeUInt16LE(method, 10); record.writeUInt32LE(crc32(bytes), 16);
    record.writeUInt32LE(data.length, 20); record.writeUInt32LE(bytes.length, 24); record.writeUInt16LE(name.length, 28); record.writeUInt32LE(at, 42);
    locals.push(local, Buffer.from(name), data);
    records.push(record, Buffer.from(name));
    at += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22), dir = Buffer.concat(records);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(records.length / 2, 8); end.writeUInt16LE(records.length / 2, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return new Uint8Array(Buffer.concat([...locals, dir, end]));
}
