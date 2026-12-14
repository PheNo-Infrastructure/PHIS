import test from "node:test";
import assert from "node:assert/strict";
import { forgetRemembered, latestOnly, remembered, Superseded } from "../src/import/gate.ts";

const later = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("latestOnly runs one at a time, and of the ones that wait only the newest runs", async () => {
  const log: string[] = [];
  let running = 0, most = 0;
  const job = (name: string, ms: number) => latestOnly(async () => {
    running++; most = Math.max(most, running); log.push("start " + name);
    await later(ms);
    running--; log.push("end " + name);
    return name;
  });
  const first = job("a", 40);
  const second = job("b", 10); // waits behind a, then a newer one comes
  const third = job("c", 10);
  const results = await Promise.allSettled([first, second, third]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  assert.ok((results[1] as PromiseRejectedResult).reason instanceof Superseded, "the one overtaken while waiting never starts");
  assert.deepEqual(log, ["start a", "end a", "start c", "end c"]);
  assert.equal(most, 1, "never two at once");
});

test("latestOnly: a failure of one does not stop the next, and an idle gate starts fresh", async () => {
  await assert.rejects(latestOnly(async () => { throw new Error("boom"); }), /boom/);
  assert.equal(await latestOnly(async () => "fine"), "fine");
  assert.equal(await latestOnly(async () => "again"), "again");
});

test("remembered reads once for the same key, again for another key or after forgetting, and does not keep a failure", async () => {
  forgetRemembered();
  let reads = 0;
  const read = async () => ++reads;
  assert.equal(await remembered("k1", read), 1);
  assert.equal(await remembered("k1", read), 1, "kept");
  assert.equal(await remembered("k2", read), 2, "another key");
  forgetRemembered();
  assert.equal(await remembered("k1", read), 3, "forgotten after a write");
  let tries = 0;
  const flaky = async () => { if (++tries === 1) throw new Error("down"); return "ok"; };
  await assert.rejects(remembered("f", flaky), /down/);
  assert.equal(await remembered("f", flaky), "ok", "a failure is not kept");
  const t0 = 1_000_000;
  forgetRemembered();
  await remembered("old", read, t0);
  const before = reads;
  await remembered("old", read, t0 + 3 * 60 * 1000);
  assert.equal(reads, before + 1, "read again after the time is up");
});
