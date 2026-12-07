import { describe, expect, test } from "bun:test";
import {
  normalCdf,
  pairByTask,
  type Pair,
  type PairsByTask,
  shouldPrune,
  wilcoxonSignedRank,
} from "./prune.ts";
import { makeRng } from "./rng.ts";

const fromDiffs = (diffs: readonly number[]): Pair[] =>
  diffs.map((d) => ({ candidate: d, best: 0 }));

const byTask = (diffs: readonly number[]): PairsByTask =>
  Object.fromEntries(diffs.map((d, i) => [`t${i}`, { candidate: d, best: 0 }]));

function normal(rng: () => number, mu: number, sd: number): number {
  const u = 1 - rng();
  return mu + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
}

function shuffle<T>(xs: T[], rng: () => number): T[] {
  for (let i = xs.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [xs[i], xs[j]] = [xs[j]!, xs[i]!];
  }
  return xs;
}

// Runs tasks one at a time in shuffled order; returns how many tasks ran before a prune, or undefined.
function prunedAt(seed: number, gap: number, totalTasks: number): number | undefined {
  const rng = makeRng(seed);
  const ids = shuffle(
    Array.from({ length: totalTasks }, (_, i) => `task-${i}`),
    rng,
  );
  const cand: Record<string, number> = {};
  const best: Record<string, number> = {};
  for (let i = 0; i < ids.length; i++) {
    const difficulty = normal(rng, 0, 1);
    // Run-to-run noise (sd 0.25 each side) is smaller than the -0.5 gap, so "clearly worse" holds.
    best[ids[i]!] = difficulty + normal(rng, 0, 0.25);
    cand[ids[i]!] = difficulty + gap + normal(rng, 0, 0.25);
    if (shouldPrune(pairByTask(cand, best), { pThreshold: 0.1, totalTasks }).prune) return i + 1;
  }
  return undefined;
}

describe("normalCdf", () => {
  test("matches standard normal table values", () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 7);
    expect(normalCdf(1.959964)).toBeCloseTo(0.975, 6);
    expect(normalCdf(-1)).toBeCloseTo(0.158655, 6);
  });
});

describe("wilcoxonSignedRank", () => {
  test("hand-worked exact example with a zero and a tie", () => {
    // |d| = 3,1,1,2,0,4 → ranks 5, 2.5, 2.5, 4, 1 (zero), 6. Statistic = 4 (the +2) + 0.5 (half the zero) = 4.5.
    // Nonzero ranks {5, 2.5, 2.5, 4, 6}: sign patterns with positive sum ≤ 4 are {}, {2.5}, {2.5}, {4} → 4 of 32.
    const r = wilcoxonSignedRank(fromDiffs([-3, -1, -1, 2, 0, -4]));
    expect(r).toEqual({ statistic: 4.5, p: 0.125, n: 6, method: "exact" });
  });

  test("hand-worked normal example", () => {
    // Ranks 1..10, only rank 10 positive → statistic 10; mean 10·11/4 = 27.5, variance 10·11·21/24 = 96.25.
    const r = wilcoxonSignedRank(fromDiffs([-1, -2, -3, -4, -5, -6, -7, -8, -9, 10]));
    expect(r.method).toBe("normal");
    expect(r.statistic).toBe(10);
    expect(r.p).toBeCloseTo(normalCdf((10 - 27.5) / Math.sqrt(96.25)), 12);
    expect(r.p).toBeCloseTo(0.0372, 4);
  });

  test("tie correction lowers the variance", () => {
    // Ties of 3 (rank 2) and 2 (rank 4.5): variance 96.25 − (24 + 6)/48 = 95.625; statistic = rank 10.
    const r = wilcoxonSignedRank(fromDiffs([-1, -1, -1, -2, -2, -3, -4, -5, -6, 7]));
    expect(r.statistic).toBe(10);
    expect(r.p).toBeCloseTo(normalCdf((10 - 27.5) / Math.sqrt(95.625)), 12);
  });

  test("exact table points with no ties", () => {
    expect(wilcoxonSignedRank(fromDiffs([-1, -2, -3, -4, -5])).p).toBe(1 / 32);
    expect(wilcoxonSignedRank(fromDiffs([-1, -2, -3, -4, -5, -6])).p).toBe(1 / 64);
  });

  test("all zeros or no pairs give p = 1", () => {
    expect(wilcoxonSignedRank(fromDiffs([0, 0, 0])).p).toBe(1);
    expect(wilcoxonSignedRank(fromDiffs(new Array(12).fill(0))).p).toBe(1);
    expect(wilcoxonSignedRank([]).p).toBe(1);
  });
});

describe("pairByTask", () => {
  test("keeps only shared tasks", () => {
    expect(pairByTask({ a: 1, b: 2, c: 3 }, { b: 5, c: 6, d: 7 })).toEqual({
      b: { candidate: 2, best: 5 },
      c: { candidate: 3, best: 6 },
    });
  });
});

describe("shouldPrune", () => {
  test("task order and key order don't change the result", () => {
    const diffs = [-3, -1, -1, 2, 0, -4, -2, -5, -6, -0.5, -7];
    const a = shouldPrune(byTask(diffs));
    const reversed: Record<string, Pair> = {};
    for (let i = diffs.length - 1; i >= 0; i--)
      reversed[`t${i}`] = { candidate: diffs[i]!, best: 0 };
    const cand = Object.fromEntries(diffs.map((d, i) => [`t${i}`, d + 10]));
    const best = Object.fromEntries(diffs.map((_, i) => [`t${i}`, 10]).reverse());
    expect(shouldPrune(reversed)).toEqual(a);
    expect(shouldPrune(pairByTask(cand, best))).toEqual(a);
  });

  test("NaN or infinite scores never prune", () => {
    const worse = [-5, -6, -7, -8, -9, -10, -11];
    expect(shouldPrune(byTask(worse)).prune).toBe(true);
    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      expect(shouldPrune(byTask([...worse, bad])).prune).toBe(false);
      const p = { ...byTask(worse), x: { candidate: 1, best: bad } };
      expect(shouldPrune(p).prune).toBe(false);
    }
  });

  test("all zeros keep the candidate", () => {
    const r = shouldPrune(byTask(new Array(20).fill(0)));
    expect(r.prune).toBe(false);
  });

  test("too few tasks or an average not below best keep the candidate", () => {
    expect(shouldPrune(byTask([-5, -6, -7, -8])).prune).toBe(false);
    expect(shouldPrune(byTask([-1, -1, -1, -1, -1, 100])).prune).toBe(false);
  });

  test("totalTasks splits the threshold over every check", () => {
    const r = shouldPrune(byTask([-1, -2, -3, -4, -5]), {
      pThreshold: 0.1,
      minTasks: 5,
      totalTasks: 14,
    });
    expect(r.threshold).toBeCloseTo(0.01, 12);
    expect(r.p).toBe(1 / 32);
    expect(r.prune).toBe(false);
    expect(shouldPrune(byTask([-1, -2, -3, -4, -5])).prune).toBe(true);
  });

  test("a clearly worse candidate is dropped before half the tasks", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const at = prunedAt(seed, -0.5, 100);
      expect(at).toBeDefined();
      expect(at!).toBeLessThan(50);
    }
  });

  test("an equal candidate is dropped in at most pThreshold of simulations", () => {
    let dropped = 0;
    const sims = 500;
    for (let seed = 1; seed <= sims; seed++)
      if (prunedAt(10_000 + seed, 0, 100) !== undefined) dropped++;
    expect(dropped / sims).toBeLessThanOrEqual(0.1);
  });

  test("bad options throw", () => {
    const p = byTask([-1, -2, -3, -4, -5]);
    expect(() => shouldPrune(p, { pThreshold: -0.1 })).toThrow("pThreshold");
    expect(() => shouldPrune(p, { pThreshold: 1.5 })).toThrow("pThreshold");
    expect(() => shouldPrune(p, { pThreshold: Number.NaN })).toThrow("pThreshold");
    expect(() => shouldPrune(p, { minTasks: 2.5 })).toThrow("minTasks");
    expect(() => shouldPrune(p, { minTasks: 0 })).toThrow("minTasks");
    expect(() => shouldPrune(p, { totalTasks: 10.5 })).toThrow("totalTasks");
    expect(() => shouldPrune(p, { minTasks: 5, totalTasks: 4 })).toThrow("totalTasks");
  });
});
