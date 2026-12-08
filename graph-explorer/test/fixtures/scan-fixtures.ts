import { gzipSync } from "node:zlib";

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
