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
