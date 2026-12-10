import { test } from "node:test";
import assert from "node:assert/strict";
import { ply, tarGz, zip } from "./fixtures/scan-fixtures.ts";
import { splitByUnit, viewingCopy, topView, zoomAbout, onScreen, pickPoint } from "../src/raw/pointcloud.js";
import { untar, splitZip, gather } from "../src/raw/archive.js";
import "../src/import/instruments/hortcontrol.raw.js";
import { readZip } from "../src/import/files.ts";

const two = [{ x: 0, y: 10, z: 0, unit: 7 }, { x: 0, y: 0, z: 0, unit: 6, rgb: [64, 0, 255] }, { x: 4, y: 2, z: 2, unit: 6 }];

const planteye = (globalThis as any).RAW_READERS.find((r: any) => r.instrument === "hortcontrol");
const { parse: parsePly, info: scanName, suggestTarget, partsOf: plantsOf } = planteye;

test("zooming keeps what is under the cursor where it is", () => {
  // a point drawn at x = k0 * base + pan, with the cursor on it, stays there at any other zoom
  const base = 0.4, pan = -0.2, cursor = 1 * base + pan;
  for (const k of [0.5, 1.15, 20]) assert.ok(Math.abs(k * base + zoomAbout(pan, cursor, k) - cursor) < 1e-9);
});

test("grabbing takes the point under the cursor, the nearest one where several lie there, and none in empty space", () => {
  const cloud = new Uint8Array(3 * 16), v = new DataView(cloud.buffer);
  // looking straight down (pitch 90 degrees): the first two lie on top of each other, the second higher
  [[0, 0, 0], [0, 0, 5], [8, 0, 0]].forEach((p, i) => p.forEach((c, j) => v.setFloat32(i * 16 + j * 4, c, true)));
  const camera = { yaw: 0, pitch: Math.PI / 2, zoom: 1, radius: 10, aspect: 1, panx: 0, pany: 0 };
  assert.deepEqual(pickPoint(cloud, camera, [0, 0], 600, 600), [0, 0, 5]);
  const [x, y] = onScreen([8, 0, 0], camera);
  assert.deepEqual(pickPoint(cloud, camera, [x, y], 600, 600), [8, 0, 0]);
  assert.equal(pickPoint(cloud, camera, [-0.9, 0.9], 600, 600), null);
});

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
  assert.deepEqual(scanName("a/3_20260108T114638_full.ply"), { scan: "3_20260108T114638", group: 3, date: "2026-01-08T11:46:38Z" });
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

test("splitZip keeps the scan archive here and hands the server a ZIP of the rest, which it reads as before", async () => {
  const text = (s: string) => new TextEncoder().encode(s);
  const files = { "t/PLY_Files/3D.tar.gz": tarGz({ "a.txt": text("x") }), "t/PLY_Files/sha256.txt": text("abc"), "t/Sheets/s.csv": text("unit,a\n1,2\n"), "t/Sheets/notes.csv": text("n".repeat(500)) };
  const split = await splitZip(new Blob([zip(files, ["t/Sheets/notes.csv"])]));
  const read = readZip(Buffer.from(await split!.sheets.arrayBuffer()));
  assert.deepEqual([...read].map(([name, b]) => [name.split("/").pop(), b.toString()]), [["s.csv", "unit,a\n1,2\n"], ["notes.csv", "n".repeat(500)]]);
  const names: string[] = [];
  for await (const f of untar(split!.archives[0]())) names.push(f.name);
  assert.deepEqual(names, ["a.txt"]);
  assert.equal(await splitZip(new Blob([zip({ "s.csv": text("a") })])), null, "a ZIP without scans goes as it is");
});

test("gather makes one file for the import out of a ZIP in a ZIP, a folder or loose files, and passes on what it reads already", async () => {
  const text = (s: string) => new TextEncoder().encode(s);
  const read = async (f: Blob) => [...readZip(Buffer.from(await f.arrayBuffer()))].map(([name, b]) => [name, b.toString()]);
  const file = (name: string, bytes: Uint8Array) => ({ path: name, file: new File([bytes], name.split("/").pop()!) });
  const inner = zip({ "s.csv": text("a,b"), "photos/0_0.jpg": text("jpg") });
  const outer = await gather([file("Boxeed.zip", zip({ "B/notes.docx": text("doc"), "B/run.zip": inner, "__MACOSX/B/._run.zip": text("x") }))]);
  assert.deepEqual(outer.opened, ["run.zip"]);
  assert.equal(outer.file.name, "run.zip");
  assert.deepEqual(await read(outer.file), [["B/notes.docx", "doc"], ["B/run/s.csv", "a,b"], ["B/run/photos/0_0.jpg", "jpg"]]);

  const folder = await gather([file("run/s.csv", text("a,b")), file("run/photos/0_0.jpg", text("jpg")), file("run/Thumbs.db", text("x"))]);
  assert.equal(folder.file.name, "run.zip");
  assert.deepEqual(await read(folder.file), [["run/s.csv", "a,b"], ["run/photos/0_0.jpg", "jpg"]]);

  for (const same of [file("s.csv", text("a")), file("e.zip", inner), file("scans.tar.gz", tarGz({ "a.txt": text("x") }))])
    assert.equal((await gather([same])).file, same.file, same.path);

  const scans = await gather([file("PLY/3D.tar.gz", tarGz({ "a.txt": text("x") })), file("PLY/sha256.txt", text("abc"))]);
  assert.equal(scans.file.name, "3D.tar.gz");
  const names: string[] = [];
  for await (const f of untar(scans.file.stream())) names.push(f.name);
  assert.deepEqual(names, ["a.txt"]);
});

test("a timelapse's scans are aligned: each standing on its lowest point, one shared scale, real sizes kept", async () => {
  const { alignSeries } = await import("../src/raw/pointcloud.js");
  const view = (pts: number[][]) => { const b = new Uint8Array(pts.length * 16), v = new DataView(b.buffer); pts.forEach((p, i) => p.forEach((x, j) => v.setFloat32(i * 16 + j * 4, x, true))); return b; };
  const read = (b: Uint8Array) => { const v = new DataView(b.buffer, b.byteOffset); return Array.from({ length: b.length / 16 }, (_, i) => [0, 1, 2].map((j) => v.getFloat32(i * 16 + j * 4, true))); };
  const small = view([[10, 5, -20], [10, 5, 20], [30, 5, 0]]); // 40 high, stem base at (10, 5, -20)
  const big = view([[-4, 2, -40], [-4, 2, 40], [60, 2, 0], [-60, 2, 10]]); // 80 high, stem base at (-4, 2, -40)
  const { frames, radius } = alignSeries([small, big]);
  const [a, b] = frames.map(read);
  assert.equal(a[0][2], b[0][2], "the lowest points land at one height");
  assert.equal(a[1][2] - a[0][2], 40, "heights are kept");
  assert.equal(b[1][2] - b[0][2], 80);
  const far = Math.max(...[...a, ...b].map((p) => Math.hypot(...p)));
  assert.ok(Math.abs(radius - far) < 1e-6, "one scale: the farthest point of any date");
  assert.equal(frames[0].length, small.length, "colours and NDVI bytes travel with the points");
});

test("a timelapse's scans are turned the same way: a plant turned on the scanner between dates lands as before (main spread and heavy side)", async () => {
  const { alignSeries } = await import("../src/raw/pointcloud.js");
  const view = (pts: number[][]) => { const b = new Uint8Array(pts.length * 16), v = new DataView(b.buffer); pts.forEach((p, i) => p.forEach((x, j) => v.setFloat32(i * 16 + j * 4, x, true))); return b; };
  const read = (b: Uint8Array) => { const v = new DataView(b.buffer, b.byteOffset); return Array.from({ length: b.length / 16 }, (_, i) => [0, 1, 2].map((j) => v.getFloat32(i * 16 + j * 4, true))); };
  const plant = [[0, 0, 0], [10, 0, 3], [40, 2, 5], [0, 8, 10], [-5, -3, 2], [3, 1, 30]]; // a long leaf on one side
  const turn = (deg: number, [dx, dy, dz]: number[]) => plant.map(([x, y, z]) => { const a = (deg * Math.PI) / 180; return [x * Math.cos(a) - y * Math.sin(a) + dx, x * Math.sin(a) + y * Math.cos(a) + dy, z + dz]; });
  const { frames } = alignSeries([view(plant), view(turn(90, [100, 50, -30])), view(turn(180, [-7, 3, 12])), view(turn(-37, [0, 0, 0]))]);
  const [a, ...rest] = frames.map(read);
  for (const b of rest) a.forEach((p, i) => p.forEach((x, j) => assert.ok(Math.abs(x - b[i][j]) < 1e-3, `point ${i} lands where it did: ${b[i]} vs ${p}`)));
  const mean = [0, 1].map((j) => a.reduce((s, p) => s + p[j], 0) / a.length);
  assert.ok(Math.hypot(...mean) < 1e-3, "centred on the mean of its points across");
});

test("a timelapse fits each date onto the one before (ICP): a new leaf that changes the plant's main spread does not turn it", async () => {
  const { alignSeries } = await import("../src/raw/pointcloud.js");
  const view = (pts: number[][]) => { const b = new Uint8Array(pts.length * 16), v = new DataView(b.buffer); pts.forEach((p, i) => p.forEach((x, j) => v.setFloat32(i * 16 + j * 4, x, true))); return b; };
  const read = (b: Uint8Array) => { const v = new DataView(b.buffer, b.byteOffset); return Array.from({ length: b.length / 16 }, (_, i) => [0, 1, 2].map((j) => v.getFloat32(i * 16 + j * 4, true))); };
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const leaf = (cx: number, cy: number, cz: number, r: number, k: number) => Array.from({ length: k }, () => [cx + (rnd() - 0.5) * r, cy + (rnd() - 0.5) * r * 0.6, cz + (rnd() - 0.5) * r * 0.3]);
  const stem = Array.from({ length: 60 }, (_, i) => [0, 0, i * 2]);
  const before = [...stem, ...leaf(40, 0, 100, 50, 300), ...leaf(-15, 20, 60, 25, 150)]; // spreads along x
  const grown = leaf(0, -120, 110, 80, 500); // a long new leaf along y: the main spread turns
  const t = (deg: number) => { const a = (deg * Math.PI) / 180; return ([x, y, z]: number[]) => [x * Math.cos(a) - y * Math.sin(a) + 30, x * Math.sin(a) + y * Math.cos(a) - 12, z]; };
  const after = [...before, ...grown].map(t(70)); // turned 70 degrees on the scanner and moved
  const { frames } = alignSeries([view(before), view(after)]);
  const [a, b] = frames.map(read);
  const off = Math.max(...a.map((p, i) => Math.hypot(p[0] - b[i][0], p[1] - b[i][1])));
  assert.ok(off < 1, `the plant that was there lands where it was (off by ${off.toFixed(2)})`);
});
