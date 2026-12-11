import { test } from "node:test";
import assert from "node:assert/strict";
import { etaSquared, effectOf } from "../src/effect.ts";

test("etaSquared: 1 when the level explains everything, near 0 when the levels overlap, null when it cannot be told", () => {
  assert.ok(Math.abs(etaSquared([[1, 1], [9, 9]])! - 1) < 1e-9);
  assert.ok(etaSquared([[1, 9], [1, 9]])! < 1e-9);
  assert.equal(etaSquared([[1], [2, 3]]), null); // a level with one plant
  assert.equal(etaSquared([[5, 5], [5, 5]]), null); // nothing varies
  assert.equal(etaSquared([[1, 2]]), null); // one level
});

test("effectOf: scores the last scan where every level has two plants, ids matched by path", () => {
  const v = (...xs: (number | null)[]) => xs.map((x) => (x == null ? null : { v: x }));
  const plants = [
    { id: "http://h/id/so/a", values: v(1, 2, null) },
    { id: "http://h/id/so/b", values: v(1, 2, 7) },
    { id: "http://h/id/so/c", values: v(1, 9, null) },
    { id: "http://h/id/so/d", values: v(1, 9, 3) },
  ];
  const levels = [new Set(["id/so/a", "id/so/b"]), new Set(["id/so/c", "id/so/d"])];
  // the last scan has one value per level (no score), so the second scan counts: 1.5 against 9
  assert.ok(effectOf(levels, plants, 3)! > 0.9);
  assert.equal(effectOf(levels, plants.slice(0, 2), 3), null); // one level has no plants at all
});
