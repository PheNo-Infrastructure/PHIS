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
// ICP about the vertical: the turn (cos, sin) and sideways shift that best lay the points src onto dst (both [x, y, z]
// lists, src already roughly placed). Each round pairs every point with its nearest within reach (a grid of that size)
// and keeps the closest 80%, so new growth with nothing to pair finds no partner and does not pull. Eight starting turns
// are steered from the plant's whole size down on a few hundred points, then refined on all of them down to a few times
// the gap between neighbouring points; the one that lays the most of the plant onto the one before wins. Null when too
// little pairs up.
function icpYaw(src, dst) {
  let ext = 1;
  for (const p of dst) ext = Math.max(ext, Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2]));
  const gaps = [];
  for (let i = 0; i < dst.length; i += Math.max(1, Math.floor(dst.length / 200))) {
    let d = Infinity;
    for (const r of dst) if (r !== dst[i]) d = Math.min(d, (r[0] - dst[i][0]) ** 2 + (r[1] - dst[i][1]) ** 2 + (r[2] - dst[i][2]) ** 2);
    gaps.push(Math.sqrt(d));
  }
  const fine = Math.min(ext / 2, 3 * gaps.sort((x, y) => x - y)[gaps.length >> 1]);
  const reaches = [ext, ext / 2, ext / 4, ext / 8, ext / 16, ext / 32, ext / 64].filter((r) => r > fine).concat(fine);
  const thin = (pts) => pts.filter((_, i) => i % Math.max(1, Math.ceil(pts.length / 300)) === 0);
  const gridOf = (pts, cell) => { const g = new Map(); for (const q of pts) { const k = cellKey(q, cell); (g.get(k) ?? g.set(k, []).get(k)).push(q); } return { g, cell }; };
  const run = (fit, pts, grids, rounds) => {
    let { a, tx, ty } = fit, err = Infinity, used = 0;
    for (const { g, cell } of grids) for (let round = 0; round < rounds; round++) {
      const c = Math.cos(a), s = Math.sin(a), pairs = [];
      for (const p of pts) {
        const m = [p[0] * c - p[1] * s + tx, p[0] * s + p[1] * c + ty, p[2]];
        let q = null, d = cell * cell;
        const [i, j, k] = m.map((v) => Math.floor(v / cell));
        for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) for (let dk = -1; dk <= 1; dk++)
          for (const r of g.get(((i + di) * 4096 + (j + dj)) * 4096 + (k + dk)) ?? []) { const e = (r[0] - m[0]) ** 2 + (r[1] - m[1]) ** 2 + (r[2] - m[2]) ** 2; if (e < d) { d = e; q = r; } }
        if (q) pairs.push([p, q, d]);
      }
      if (pairs.length < 10) return null;
      pairs.sort((x, y) => x[2] - y[2]);
      const kept = pairs.slice(0, Math.ceil(pairs.length * 0.8));
      let px = 0, py = 0, qx = 0, qy = 0;
      for (const [p, q] of kept) { px += p[0]; py += p[1]; qx += q[0]; qy += q[1]; }
      px /= kept.length; py /= kept.length; qx /= kept.length; qy /= kept.length;
      let num = 0, den = 0;
      for (const [p, q] of kept) { const ux = p[0] - px, uy = p[1] - py, vx = q[0] - qx, vy = q[1] - qy; num += ux * vy - uy * vx; den += ux * vx + uy * vy; }
      a = Math.atan2(num, den);
      tx = qx - (px * Math.cos(a) - py * Math.sin(a)); ty = qy - (px * Math.sin(a) + py * Math.cos(a));
      err = Math.sqrt(kept.reduce((t, x) => t + x[2], 0) / kept.length); used = pairs.length / pts.length;
    }
    return { a, tx, ty, score: err + grids.at(-1).cell * (1 - used) }; // close fits of most of the plant win
  };
  // How much of the plant lies on the one before (its share of points with a neighbour within reach): the measure the
  // candidates are judged by, on all the points (on a few hundred, it is noise).
  const near = gridOf(dst, 2 * fine);
  const overlap = ({ a, tx, ty }) => {
    const c = Math.cos(a), s = Math.sin(a), cell = near.cell;
    let k = 0;
    for (const p of src) {
      const m = [p[0] * c - p[1] * s + tx, p[0] * s + p[1] * c + ty, p[2]], [i, j, l] = m.map((v) => Math.floor(v / cell));
      found: for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) for (let dl = -1; dl <= 1; dl++)
        for (const r of near.g.get(((i + di) * 4096 + (j + dj)) * 4096 + (l + dl)) ?? []) if ((r[0] - m[0]) ** 2 + (r[1] - m[1]) ** 2 + (r[2] - m[2]) ** 2 < cell * cell) { k++; break found; }
    }
    return k / src.length;
  };
  const srcFew = thin(src), dstFew = thin(dst), few = reaches.map((cell) => gridOf(dstFew, cell));
  const all = reaches.filter((cell) => cell <= 2 * fine).map((cell) => gridOf(dst, cell));
  let best = null;
  for (let q = 0; q < 8; q++) {
    const rough = run({ a: (q * Math.PI) / 4, tx: 0, ty: 0 }, srcFew, few, 4);
    const f = rough && (run(rough, src, all, 4) ?? rough);
    if (f) { f.overlap = overlap(f); if (!best || f.overlap > best.overlap) best = f; }
  }
  if (!best) return null;
  return { c: Math.cos(best.a), s: Math.sin(best.a), tx: best.tx, ty: best.ty };
}
const cellKey = (p, cell) => (Math.floor(p[0] / cell) * 4096 + Math.floor(p[1] / cell)) * 4096 + Math.floor(p[2] / cell);

export function alignSeries(views) {
  const dv = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const at = (v, i, j) => v.getFloat32(i * 16 + j * 4, true);
  // Each date: centred on the mean of its points across, turned about the vertical so its main spread (the larger
  // principal axis of x/y) lies along x with its heavier side (third moment) towards +x, standing on its lowest point.
  // The scanner's up stays up: a full 3D PCA would lay seedlings (wider than tall) on their side.
  const poses = views.map((b) => {
    const v = dv(b), n = b.length / 16;
    let mx = 0, my = 0, lo = Infinity, xx = 0, yy = 0, xy = 0, skew = 0;
    for (let i = 0; i < n; i++) { mx += at(v, i, 0) / n; my += at(v, i, 1) / n; lo = Math.min(lo, at(v, i, 2)); }
    for (let i = 0; i < n; i++) { const dx = at(v, i, 0) - mx, dy = at(v, i, 1) - my; xx += dx * dx; yy += dy * dy; xy += dx * dy; }
    const turn = -0.5 * Math.atan2(2 * xy, xx - yy);
    let c = Math.cos(turn), s = Math.sin(turn);
    for (let i = 0; i < n; i++) skew += ((at(v, i, 0) - mx) * c - (at(v, i, 1) - my) * s) ** 3;
    if (skew < 0) { c = -c; s = -s; } // half a turn more
    return { mx, my, lo, c, s };
  });
  const place = (v, i, p) => { const dx = at(v, i, 0) - p.mx, dy = at(v, i, 1) - p.my; return [dx * p.c - dy * p.s, dx * p.s + dy * p.c, at(v, i, 2) - p.lo]; };
  // Then each date is fitted onto the one before it (ICP, on at most 2000 of its points), so new growth that changes
  // its main spread does not turn it. The fit is folded into its pose.
  const sample = (f) => { const v = dv(views[f]), n = views[f].length / 16, step = Math.max(1, Math.ceil(n / 2000)), out = []; for (let i = 0; i < n; i += step) out.push(place(v, i, poses[f])); return out; };
  let prev = views.length ? sample(0) : [];
  for (let f = 1; f < views.length; f++) {
    const fit = icpYaw(sample(f), prev), p = poses[f];
    if (fit) { // turn by fit after the pose's own turn; the shift moves the centre
      const c = p.c * fit.c - p.s * fit.s, s = p.s * fit.c + p.c * fit.s;
      p.mx -= (fit.tx * c + fit.ty * s); p.my -= (-fit.tx * s + fit.ty * c); p.c = c; p.s = s;
    }
    prev = sample(f);
  }
  let top = 0;
  views.forEach((b, f) => { const v = dv(b); for (let i = 0; i < b.length / 16; i++) top = Math.max(top, at(v, i, 2) - poses[f].lo); });
  let radius = 1;
  const frames = views.map((b, f) => {
    const out = b.slice(), v = dv(out);
    for (let i = 0; i < out.length / 16; i++) {
      const [x, y, z] = place(v, i, poses[f]);
      v.setFloat32(i * 16, x, true); v.setFloat32(i * 16 + 4, y, true); v.setFloat32(i * 16 + 8, z - top / 2, true); // the tallest date's middle at the centre
      radius = Math.max(radius, Math.hypot(x, y, z - top / 2));
    }
    return out;
  });
  return { frames, radius };
}
