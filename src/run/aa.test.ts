import { expect, test } from "bun:test";
import { classifyChange } from "../core/verdict.ts";
import { checkNoise, compareAfterAA } from "./aa.ts";
import type { LoadSource } from "./load.ts";
import type { Slot } from "./schedule.ts";

const idle: LoadSource = { snapshot: () => ({ busyMs: 0, totalMs: 0 }) };
const base = {
  baseline: "base",
  items: ["a", "b", "c"],
  repeats: 6,
  seed: 3,
  load: idle,
  sleep: async () => {},
};

const timing = (wallMs: number) => ({
  result: { wallMs, exitCode: 0, timedOut: false, signal: null },
});

// Same baseline on both sides: timings depend on item and repeat, never on the A/B label.
const stable = async (slot: Slot) =>
  timing(100 + slot.item.charCodeAt(0) + ((slot.repeat * 7) % 5));

// B is half as fast again: the "same" program clearly doesn't match itself.
const noisy = async (slot: Slot) =>
  timing((slot.candidate === "B" ? 150 : 100) + ((slot.repeat * 7) % 5));

test("a stable baseline passes and gives a noise value", async () => {
  const seen: string[] = [];
  const out = await checkNoise({
    ...base,
    runOne: async (slot, baseline) => {
      seen.push(baseline);
      return stable(slot);
    },
  });
  expect(out.ok).toBe(true);
  if (out.ok) {
    expect(out.noise).toBeGreaterThanOrEqual(0);
    expect(out.noise).toBeLessThan(0.1);
  }
  expect(new Set(seen)).toEqual(new Set(["base"]));
});

test("A and B that clearly differ end with machine too noisy and never compare", async () => {
  let compared = false;
  const out = await compareAfterAA({
    ...base,
    runOne: noisy,
    compare: async () => {
      compared = true;
      return "result";
    },
  });
  expect(out.ok).toBe(false);
  if (!out.ok) {
    expect(out.verdict).toStartWith("machine too noisy: ");
    expect(out.verdict).toContain("Close heavy programs");
  }
  expect(compared).toBe(false);
});

test("no successful runs is also too noisy", async () => {
  const out = await checkNoise({
    ...base,
    runOne: async () => ({
      result: { wallMs: 5, exitCode: 1, timedOut: false, signal: null },
    }),
  });
  expect(out).toEqual({
    ok: false,
    verdict: "machine too noisy: A/A run produced no interval. Close heavy programs and try again.",
    reason: "A/A run produced no interval",
    disturbed: 0,
    dropped: 0,
    busyKept: 0,
    unknown: 0,
    tooSmall: 0,
  });
});

test("on a pass, compare receives the measured noise", async () => {
  const got: number[] = [];
  const out = await compareAfterAA({
    ...base,
    runOne: stable,
    compare: async (noise) => {
      got.push(noise);
      return classifyChange({ lower: 1, upper: 1, scale: "ratio" }, { noise });
    },
  });
  expect(got).toHaveLength(1);
  expect(out).toEqual({
    ok: true,
    noise: got[0]!,
    disturbed: 0,
    dropped: 0,
    busyKept: 0,
    unknown: 0,
    tooSmall: 0,
    result: "within-noise",
  });
});

test("an always-busy machine reports how many runs were dropped", async () => {
  let busyMs = 0;
  let totalMs = 0;
  const busy: LoadSource = {
    snapshot: () => ({ busyMs: (busyMs += 900), totalMs: (totalMs += 1000) }),
  };
  let compared = false;
  const out = await compareAfterAA({
    ...base,
    load: busy,
    maxRequeues: 1,
    runOne: stable,
    compare: async () => {
      compared = true;
      return "result";
    },
  });
  // 2 sides x 3 items x 6 repeats = 36 slots, each tried twice and then dropped.
  expect(out).toEqual({
    ok: false,
    reason: "36 run(s) dropped because the machine stayed busy",
    verdict:
      "machine too noisy: 36 run(s) dropped because the machine stayed busy. Close heavy programs and try again.",
    disturbed: 72,
    dropped: 36,
    busyKept: 0,
    unknown: 0,
    tooSmall: 0,
  });
  expect(compared).toBe(false);
});

test("the chosen metric is compared, and runs without a reading are counted as unknown", async () => {
  const out = await checkNoise({
    ...base,
    metric: "peakMemoryBytes",
    runOne: async (slot) => ({
      result: {
        // Wall time alone would look far too noisy; memory is steady.
        wallMs: slot.candidate === "B" ? 150 : 100,
        peakMemoryBytes: slot.repeat === 0 ? null : 1000 + ((slot.repeat * 7) % 5),
        exitCode: 0,
        timedOut: false,
        signal: null,
      },
    }),
  });
  expect(out.ok).toBe(true);
  // Repeat 0 of every item on both sides: 3 items x 2 sides.
  expect(out.unknown).toBe(6);
});

test("a reading of 0 is counted as too small, not as missing", async () => {
  const out = await checkNoise({
    ...base,
    metric: "cpuMs",
    runOne: async (slot) => ({
      result: {
        wallMs: 100,
        cpuMs: slot.repeat === 0 ? 0 : 100 + ((slot.repeat * 7) % 5),
        exitCode: 0,
        timedOut: false,
        signal: null,
      },
    }),
  });
  expect(out.ok).toBe(true);
  expect(out.unknown).toBe(0);
  expect(out.tooSmall).toBe(6);
});
