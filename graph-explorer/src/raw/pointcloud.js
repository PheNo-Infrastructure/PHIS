// Point clouds, whatever scanner made them: parts, the viewing copy and the picture. A cloud is { n, xyz, rgb, ndvi, unit }.
// Plain JS shared by the page (inlined) and the tests.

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
// Zooming by k about the cursor: where the picture's middle must move so that what is under the cursor stays there.
// One axis, in the screen's -1..1.
export const zoomAbout = (pan, cursor, k) => cursor - (cursor - pan) * k;

// Where the viewer draws a point, in the screen's -1..1: the same sums as its vertex shader. Third value: how near it is.
export function onScreen([x, y, z], { yaw, pitch, zoom, radius, aspect, panx, pany }) {
  const a = Math.cos(yaw), b = Math.sin(yaw), e = Math.cos(pitch), f = Math.sin(pitch), qx = a * x - b * y, qy = b * x + a * y;
  const near = (-e * qy + f * z) / radius, w = 2.6 - near;
  return [((qx / radius) * 2 * zoom) / aspect / w + panx, (((f * qy + e * z) / radius) * 2 * zoom) / w + pany, near];
}

// The point the cursor holds in a viewing copy: of those within `reach` pixels, the nearest to the eye. null when none is.
export function pickPoint(bytes, camera, [cx, cy], width, height, reach = 8) {
  const v = new DataView(bytes.buffer, bytes.byteOffset);
  let best = null, nearest = -Infinity;
  for (let i = 0; i < bytes.length; i += 16) {
    const point = [v.getFloat32(i, true), v.getFloat32(i + 4, true), v.getFloat32(i + 8, true)], [x, y, near] = onScreen(point, camera);
    if (near > nearest && Math.hypot(((x - cx) * width) / 2, ((y - cy) * height) / 2) <= reach) { best = point; nearest = near; }
  }
  return best;
}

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

// A timelapse of one plant: each scan's viewing copy moved so its stem base (the middle of its lowest points, the bottom 3%
// of its height) sits on one spot, then all moved together so the whole series sits in the middle. One scale (`radius`, the
// farthest point of any date) for all, so the plant grows on screen instead of each scan filling it.
export function alignSeries(views) {
  const dv = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const bases = views.map((b) => {
    const v = dv(b), n = b.length / 16;
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n; i++) { const z = v.getFloat32(i * 16 + 8, true); lo = Math.min(lo, z); hi = Math.max(hi, z); }
    const cut = lo + (hi - lo) * 0.03;
    let x = 0, y = 0, k = 0;
    for (let i = 0; i < n; i++) if (v.getFloat32(i * 16 + 8, true) <= cut) { x += v.getFloat32(i * 16, true); y += v.getFloat32(i * 16 + 4, true); k++; }
    return [x / (k || 1), y / (k || 1), lo];
  });
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  views.forEach((b, f) => {
    const v = dv(b);
    for (let i = 0; i < b.length / 16; i++) for (let j = 0; j < 3; j++) {
      const x = v.getFloat32(i * 16 + j * 4, true) - bases[f][j];
      lo[j] = Math.min(lo[j], x); hi[j] = Math.max(hi[j], x);
    }
  });
  const mid = lo.map((x, j) => (x + hi[j]) / 2);
  let radius = 1;
  const frames = views.map((b, f) => {
    const out = b.slice(), v = dv(out);
    for (let i = 0; i < out.length / 16; i++) {
      for (let j = 0; j < 3; j++) v.setFloat32(i * 16 + j * 4, v.getFloat32(i * 16 + j * 4, true) - bases[f][j] - mid[j], true);
      radius = Math.max(radius, Math.hypot(v.getFloat32(i * 16, true), v.getFloat32(i * 16 + 4, true), v.getFloat32(i * 16 + 8, true)));
    }
    return out;
  });
  return { frames, radius };
}
