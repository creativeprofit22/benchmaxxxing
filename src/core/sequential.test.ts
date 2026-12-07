import { describe, expect, test } from "bun:test";
import { makeRng } from "./rng.ts";
import {
  confidenceSequence,
  decideStop,
  sequentialHalfwidth,
  sequentialRho,
  type StopOptions,
} from "./sequential.ts";

// Box–Muller normal draws from the seeded uniform generator.
function normal(rng: () => number, mu: number, sd: number): () => number {
  return () => {
    const u = 1 - rng();
    return mu + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
  };
}

// Checks after every batch until a decision other than continue; returns that decision and n.
function simulate(draw: () => number, opts: StopOptions, batch = 10) {
  const diffs: number[] = [];
  for (;;) {
    for (let i = 0; i < batch; i++) diffs.push(draw());
    const r = decideStop(diffs, opts);
    if (r.decision !== "continue") return r;
  }
}

describe("confidenceSequence", () => {
  test("matches reference values computed independently in Python", () => {
    // Python: rho = sqrt((-2 ln a + ln(-2 ln a + 1)) / t); halfwidth per GrowthBook tests.py.
    expect(sequentialRho(0.05, 5000)).toBeCloseTo(0.03984006677137368, 12);
    expect(sequentialRho(0.05, 100)).toBeCloseTo(0.28171181376963167, 12);
    expect(sequentialHalfwidth(1, 100, 0.05, 5000)).toBeCloseTo(0.6694388617066039, 12);
    expect(sequentialHalfwidth(0.04, 100, 0.05, 100)).toBeCloseTo(0.060704179807525065, 12);
  });

  test("bounds are mean ± halfwidth from the sample variance", () => {
    const diffs = [1, 2, 3, 4];
    const cs = confidenceSequence(diffs, { alpha: 0.05, tuning: 100 });
    const hw = sequentialHalfwidth(5 / 3, 4, 0.05, 100);
    expect(cs.n).toBe(4);
    expect(cs.mean).toBe(2.5);
    expect(cs.halfwidth).toBeCloseTo(hw, 12);
    expect(cs.lower).toBeCloseTo(2.5 - hw, 12);
    expect(cs.upper).toBeCloseTo(2.5 + hw, 12);
  });

  test("narrows as runs grow", () => {
    const widths = [10, 50, 200, 1000].map((n) => sequentialHalfwidth(1, n, 0.05, 100));
    for (let i = 1; i < widths.length; i++) expect(widths[i]!).toBeLessThan(widths[i - 1]!);
  });

  test("undefined bounds with fewer than 2 values or a broken value", () => {
    for (const diffs of [[], [1], [1, Number.NaN, 2], [1, Infinity]]) {
      const cs = confidenceSequence(diffs);
      expect(cs.lower).toBeUndefined();
      expect(cs.upper).toBeUndefined();
      expect(cs.n).toBe(diffs.length);
    }
  });

  test("zero variance gives a zero-width interval", () => {
    const cs = confidenceSequence([0.5, 0.5, 0.5]);
    expect(cs.lower).toBe(0.5);
    expect(cs.upper).toBe(0.5);
  });

  test("bad alpha or tuning throws", () => {
    for (const alpha of [0, 1, -0.1, Number.NaN]) {
      expect(() => confidenceSequence([1, 2], { alpha })).toThrow();
    }
    for (const tuning of [0, -1, Infinity, Number.NaN]) {
      expect(() => confidenceSequence([1, 2], { tuning })).toThrow();
    }
  });
});

describe("decideStop", () => {
  const base = { minEffect: 0.05, maxRuns: 100 };
  const ramp = (n: number, centre: number, spread: number) =>
    Array.from({ length: n }, (_, i) => centre + spread * (i % 2 === 0 ? 1 : -1));

  test("win when the whole range is above zero", () => {
    const r = decideStop(ramp(20, 1, 0.1), base);
    expect(r.decision).toBe("win");
    expect(r.lower!).toBeGreaterThan(0);
    expect(r.reason).toContain("candidate is better");
    expect(r.reason).toContain("20 runs");
  });

  test("loss when the whole range is below zero", () => {
    const r = decideStop(ramp(20, -1, 0.1), base);
    expect(r.decision).toBe("loss");
    expect(r.reason).toContain("candidate is worse");
  });

  test("even when the whole range sits within ±minEffect", () => {
    const r = decideStop(ramp(40, 0, 0.001), base);
    expect(r.decision).toBe("even");
    expect(r.reason).toContain("no meaningful difference");
  });

  test("continue when unclear, max-reached at maxRuns", () => {
    expect(decideStop(ramp(20, 0, 1), base).decision).toBe("continue");
    const r = decideStop(ramp(20, 0, 1), { ...base, maxRuns: 20 });
    expect(r.decision).toBe("max-reached");
    expect(r.reason).toContain("20 runs");
  });

  test("minRuns blocks an early decision", () => {
    const diffs = ramp(6, 1, 0.01);
    expect(confidenceSequence(diffs).lower!).toBeGreaterThan(0);
    const r = decideStop(diffs, base);
    expect(r.decision).toBe("continue");
    expect(r.reason).toContain("only 6 of at least 10 runs");
    expect(decideStop(diffs, { ...base, minRuns: 5 }).decision).toBe("win");
    expect(decideStop(diffs, { ...base, maxRuns: 10, minRuns: 10 }).decision).toBe("continue");
  });

  test("broken values never decide", () => {
    const diffs = [...ramp(20, 1, 0.1), Number.NaN];
    expect(decideStop(diffs, base).decision).toBe("continue");
    expect(decideStop(diffs, { ...base, maxRuns: 21 }).decision).toBe("max-reached");
  });

  test("bad options throw", () => {
    const d = ramp(20, 0, 1);
    expect(() => decideStop(d, { minEffect: -0.1, maxRuns: 100 })).toThrow();
    expect(() => decideStop(d, { minEffect: 0, maxRuns: 10.5 })).toThrow();
    expect(() => decideStop(d, { minEffect: 0, maxRuns: 5 })).toThrow();
    expect(() => decideStop(d, { minEffect: 0, maxRuns: 100, minRuns: 1 })).toThrow();
  });
});

describe("simulations (seeded)", () => {
  test("A vs A: false win or loss rate stays at or below alpha", () => {
    const alpha = 0.05;
    const comparisons = 2000;
    const rng = makeRng(0x5e9_a0a0);
    const draw = normal(rng, 0, 1);
    let falses = 0;
    for (let i = 0; i < comparisons; i++) {
      const r = simulate(draw, { alpha, minEffect: 0, maxRuns: 200 });
      if (r.decision === "win" || r.decision === "loss") falses++;
    }
    const rate = falses / comparisons;
    console.log(`A vs A false win/loss rate: ${rate} (${falses}/${comparisons}), alpha ${alpha}`);
    expect(rate).toBeLessThanOrEqual(alpha);
  });

  test("true 10% difference: mostly wins before maxRuns", () => {
    const comparisons = 500;
    const maxRuns = 1000;
    const rng = makeRng(0x5e9_b0b0);
    const draw = normal(rng, 0.1, 0.2);
    let wins = 0;
    const used: number[] = [];
    for (let i = 0; i < comparisons; i++) {
      const r = simulate(draw, { minEffect: 0.02, maxRuns });
      if (r.decision === "win") wins++;
      used.push(r.n);
    }
    used.sort((a, b) => a - b);
    const medianRuns = used[Math.floor(used.length / 2)]!;
    console.log(`10% difference: win rate ${wins / comparisons}, median runs ${medianRuns}`);
    expect(wins / comparisons).toBeGreaterThan(0.5);
    expect(medianRuns).toBeLessThan(maxRuns);
  });
});
