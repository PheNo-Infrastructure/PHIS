// The import's review asks for a new plan after every change (a device, a name, the reuse switch), and each plan asks PHIS a lot.
// Two guards keep a run of quick clicks from piling that work onto a small OpenSILEX:
//  - latestOnly: one plan at a time per account, and of the ones waiting only the newest runs (the page shows only the newest anyway);
//  - remembered: what PHIS holds is read once for a short while, not again for every plan.
import { accountKey } from "../session.ts";

export class Superseded extends Error {
  constructor() { super("A newer review of this file replaced this one."); }
}

const tails = new Map<string, Promise<unknown>>();
const newest = new Map<string, number>();

export async function latestOnly<T>(work: () => Promise<T>): Promise<T> {
  const key = accountKey("plan");
  const mine = (newest.get(key) ?? 0) + 1;
  newest.set(key, mine);
  const idle = !tails.has(key); // nothing running: this one starts at once, whatever comes after
  const before = tails.get(key) ?? Promise.resolve();
  const run = before.catch(() => {}).then(() => {
    if (!idle && newest.get(key) !== mine) throw new Superseded(); // a newer one came while this waited: it never starts
    return work();
  });
  const tail = run.catch(() => {});
  tails.set(key, tail);
  try { return await run; }
  finally { if (tails.get(key) === tail) { tails.delete(key); newest.delete(key); } } // idle again: nothing to remember
}

const kept = new Map<string, { at: number; value: Promise<unknown> }>();
const KEEP_MS = 2 * 60 * 1000, MAX_KEPT = 6;

// The same answer for the same key (per account) for a couple of minutes; a failure is not kept.
export function remembered<T>(key: string, read: () => Promise<T>, now = Date.now()): Promise<T> {
  const k = accountKey(key);
  const hit = kept.get(k);
  if (hit && now - hit.at < KEEP_MS) return hit.value as Promise<T>;
  const value = read();
  kept.set(k, { at: now, value });
  value.catch(() => { if (kept.get(k)?.value === value) kept.delete(k); });
  for (const old of [...kept.keys()].slice(0, Math.max(0, kept.size - MAX_KEPT))) kept.delete(old);
  return value;
}

// After anything that writes to PHIS (an import run), what was remembered is out of date.
export const forgetRemembered = () => kept.clear();
