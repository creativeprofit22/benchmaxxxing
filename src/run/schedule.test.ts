import { expect, test } from "bun:test";
import { buildSchedule, positionCounts } from "./schedule.ts";

const names = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

for (const n of [3, 4]) {
  test(`${n} candidates × ${n} items × ${n} repeats: every candidate in every position equally`, () => {
    const candidates = names("c", n);
    const slots = buildSchedule({ candidates, items: names("i", n), repeats: n, seed: 11 });
    expect(slots).toHaveLength(n * n * n);
    const counts = positionCounts(slots);
    expect(Object.keys(counts).sort()).toEqual(candidates);
    for (const c of candidates) expect(counts[c]).toEqual(Array(n).fill(n));
  });
}

test("slot count is (warmup + repeats) × items × candidates and indexes run in order", () => {
  const slots = buildSchedule({
    candidates: ["a", "b"],
    items: ["x", "y", "z"],
    repeats: 4,
    warmupRepeats: 2,
    seed: 3,
  });
  expect(slots).toHaveLength((2 + 4) * 3 * 2);
  expect(slots.map((s) => s.index)).toEqual(slots.map((_, i) => i));
  expect(slots.filter((s) => s.phase === "warmup")).toHaveLength(2 * 3 * 2);
});

test("warmup slots are excluded from position counts", () => {
  const slots = buildSchedule({
    candidates: ["a", "b", "c"],
    items: ["x"],
    repeats: 3,
    warmupRepeats: 2,
    seed: 5,
  });
  const total = Object.values(positionCounts(slots))
    .flat()
    .reduce((s, x) => s + x, 0);
  expect(total).toBe(3 * 3);
});

test("same seed gives the same schedule, another seed a different order", () => {
  const opts = { candidates: names("c", 5), items: names("i", 5), repeats: 3 };
  const a = buildSchedule({ ...opts, seed: 1 });
  expect(buildSchedule({ ...opts, seed: 1 })).toEqual(a);
  const b = buildSchedule({ ...opts, seed: 2 });
  expect(b.map((s) => s.candidate + s.item)).not.toEqual(a.map((s) => s.candidate + s.item));
});

test("empty candidates or items give no slots", () => {
  expect(buildSchedule({ candidates: [], items: ["x"], repeats: 3, seed: 1 })).toEqual([]);
  expect(buildSchedule({ candidates: ["a"], items: [], repeats: 3, seed: 1 })).toEqual([]);
  expect(positionCounts([])).toEqual({});
});

test("matches the bench kit's schedule.mjs exactly", () => {
  const slots = buildSchedule({
    candidates: ["a", "b", "c"],
    items: ["x", "y"],
    repeats: 2,
    warmupRepeats: 1,
    seed: 7,
  });
  // Source: the original bench-kit schedule.mjs run with this config.
  expect(slots.map((s) => [s.phase, s.repeat, s.item, s.candidate, s.position].join(":"))).toEqual([
    "warmup:0:x:c:0",
    "warmup:0:x:b:1",
    "warmup:0:x:a:2",
    "warmup:0:y:b:0",
    "warmup:0:y:a:1",
    "warmup:0:y:c:2",
    "measure:0:x:b:0",
    "measure:0:x:a:1",
    "measure:0:x:c:2",
    "measure:0:y:a:0",
    "measure:0:y:c:1",
    "measure:0:y:b:2",
    "measure:1:x:a:0",
    "measure:1:x:c:1",
    "measure:1:x:b:2",
    "measure:1:y:c:0",
    "measure:1:y:b:1",
    "measure:1:y:a:2",
  ]);
});
