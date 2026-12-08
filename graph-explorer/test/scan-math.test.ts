import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { parsePly, splitByUnit, viewingCopy, topView, untar, scanName, suggestTarget, plantsOf } from "../src/scan-math.js";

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

const two = [{ x: 0, y: 10, z: 0, unit: 7 }, { x: 0, y: 0, z: 0, unit: 6, rgb: [64, 0, 255] }, { x: 4, y: 2, z: 2, unit: 6 }];

test("parsePly reads points and brightens colours; splitByUnit orders by unit", () => {
  const p = parsePly(ply(two));
  assert.equal(p.n, 3);
  assert.deepEqual([...p.rgb.slice(3, 6)], [128, 0, 255]);
  const parts = splitByUnit(p);
  assert.deepEqual(parts.map((s) => [s.n, s.unit[0]]), [[2, 6], [1, 7]]);
});

test("a PLY that isn't binary little-endian with these properties is refused", () => {
  assert.throws(() => parsePly(new TextEncoder().encode("ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nend_header\n1\n")), /PlantEye/);
});

test("viewingCopy is 16 bytes a point, centred", () => {
  const copy = viewingCopy(splitByUnit(parsePly(ply(two)))[0]);
  assert.equal(copy.length, 32);
  const f = new DataView(copy.buffer);
  assert.deepEqual([f.getFloat32(0, true), f.getFloat32(4, true), f.getFloat32(8, true)], [-2, -1, -1]);
  assert.equal(copy[15], 128); // ndvi 0.5
});

test("topView paints only where points are, the highest one winning", () => {
  const p = parsePly(ply([{ x: 0, y: 0, z: 0, unit: 1, rgb: [255, 0, 0] }, { x: 0, y: 0, z: 5, unit: 1, rgb: [0, 255, 0] }, { x: 9, y: 9, z: 0, unit: 1 }]));
  const img = topView(p, 20);
  const at = (x: number, y: number) => [...img.rgba.slice((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];
  assert.deepEqual(at(0, img.height - 2), [0, 255, 0, 255]);
  assert.deepEqual(at(0, 0), [20, 20, 20, 255]);
});

test("untar yields the files of a gzipped tar", async () => {
  const gz = tarGz({ "d/a.txt": new TextEncoder().encode("hello"), "d/b.bin": new Uint8Array(700).fill(7) });
  const seen: [string, number][] = [];
  for await (const f of untar(new Blob([gz]).stream())) seen.push([f.name, f.bytes.length]);
  assert.deepEqual(seen, [["d/a.txt", 5], ["d/b.bin", 700]]);
});

test("layout rule: file name, suggested object, plants in order", () => {
  assert.deepEqual(scanName("a/3_20260108T114638_full.ply"), { scan: "3_20260108T114638", block: 3, date: "2026-01-08T11:46:38Z" });
  assert.equal(scanName("a/sha256.txt"), null);
  const objects = [
    { id: "b3", name: "Block 3", parent: null }, { id: "c10", name: "B3-C10", parent: "b3" }, { id: "c2", name: "B3-C2", parent: "b3" },
    { id: "x3", name: "Plant 3", parent: "b3" },
  ];
  assert.equal(suggestTarget(3, objects), "b3");
  assert.equal(suggestTarget(4, objects), null);
  assert.equal(suggestTarget(3, [...objects, { id: "t3", name: "Tray 3", parent: null }, { id: "k", name: "k1", parent: "t3" }]), null);
  assert.deepEqual(plantsOf("b3", objects).map((o: { id: string }) => o.id), ["c2", "c10", "x3"]);
});
