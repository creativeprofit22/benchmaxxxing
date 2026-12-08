import { describe, expect, test } from "bun:test";
import { pairedBootstrap } from "./stats.ts";
import { cheatCheck, classifyChange, DEFAULT_NOISE, noiseFromAA } from "./verdict.ts";

describe("classifyChange", () => {
  test("default noise is criterion's 1 %", () => {
    expect(DEFAULT_NOISE).toBe(0.01);
  });

  test("the four outcomes on hand-built intervals", () => {
    expect(classifyChange({ lower: 1.05, upper: 1.2 })).toBe("better");
    expect(classifyChange({ lower: 0.8, upper: 0.95 })).toBe("worse");
    expect(classifyChange({ lower: 0.995, upper: 1.005 })).toBe("within-noise");
    // Significant (clears 1) but inside the noise band: criterion's "change within noise threshold".
    expect(classifyChange({ lower: 1.002, upper: 1.008 })).toBe("within-noise");
    // Spans "no difference" and reaches past the band: too wide to tell.
    expect(classifyChange({ lower: 0.9, upper: 1.2 })).toBe("unknown");
  });

  test("difference scale", () => {
    const d = { scale: "difference" as const };
    expect(classifyChange({ ...d, lower: 0.5, upper: 2 }, { noise: 0.1 })).toBe("better");
    expect(classifyChange({ ...d, lower: -2, upper: -0.5 }, { noise: 0.1 })).toBe("worse");
    expect(classifyChange({ ...d, lower: -0.05, upper: 0.05 }, { noise: 0.1 })).toBe(
      "within-noise",
    );
    expect(classifyChange({ ...d, lower: -1, upper: 1 }, { noise: 0.1 })).toBe("unknown");
  });

  test("every failure path is unknown, never a win", () => {
    const cases: [Parameters<typeof classifyChange>[0], { noise?: number }?][] = [
      [undefined],
      [{}],
      [{ lower: 1.1 }],
      [{ upper: 1.1 }],
      [{ lower: Number.NaN, upper: 1.2 }],
      [{ lower: 1.1, upper: Infinity }],
      [{ lower: 1.2, upper: 1.05 }],
      [{ lower: -1, upper: 1.5 }],
      [{ lower: 1.1, upper: 1.2, error: "boom" }],
      [{ lower: 1.1, upper: 1.2, scale: "bogus" as "ratio" }],
      [{ lower: 1.1, upper: 1.2 }, { noise: -0.1 }],
      [{ lower: 1.1, upper: 1.2 }, { noise: Number.NaN }],
      [pairedBootstrap({ a: [1] }, { b: [1] }, { resamples: 10 })],
      [pairedBootstrap({ a: [0, 1, 2] }, { a: [1, 1, 1] }, { resamples: 200, seed: 3 })],
    ];
    for (const [ci, options] of cases) expect(classifyChange(ci, options)).toBe("unknown");
  });

  test("a throwing interval is unknown", () => {
    const ci = {
      get lower(): number {
        throw new Error("boom");
      },
      upper: 1.2,
    };
    expect(classifyChange(ci)).toBe("unknown");
  });

  test("a seeded paired bootstrap classifies end to end", () => {
    const ci = pairedBootstrap(
      { a: [10, 11, 12], b: [20, 21, 19], c: [5, 5.5, 6] },
      { a: [9, 9.5, 10], b: [18, 19, 18.5], c: [5, 5.2, 4.9] },
      { resamples: 1000, seed: 7 },
    );
    expect(classifyChange(ci)).toBe("better");
  });
});

describe("noiseFromAA", () => {
  test("passes when the interval contains no difference", () => {
    const aa = noiseFromAA({ lower: 0.98, upper: 1.03 });
    expect(aa.passed).toBe(true);
    expect(aa.noise).toBeCloseTo(Math.max(0.03, 1 / 0.98 - 1), 12);
    expect(aa.noise).toBeCloseTo(0.03, 12);
  });

  test("an A/A interval fed back in is within noise", () => {
    // 0.95 is the case where plain 1 / lower − 1 rounds the low band a hair above lower.
    const ci = { lower: 0.95, upper: 1.02 };
    const aa = noiseFromAA(ci);
    expect(aa.noise).toBeCloseTo(1 / 0.95 - 1, 12);
    expect(classifyChange(ci, { noise: aa.noise })).toBe("within-noise");
    for (let lo = 0.5; lo <= 1; lo += 0.01) {
      for (let hi = 1; hi <= 1.5; hi += 0.01) {
        const grid = { lower: lo, upper: hi };
        expect(classifyChange(grid, { noise: noiseFromAA(grid).noise })).toBe("within-noise");
      }
    }
  });

  test("a ratio interval at or below zero gives no noise", () => {
    expect(noiseFromAA({ lower: 0, upper: 1.1 }).noise).toBeUndefined();
    expect(noiseFromAA({ lower: -0.5, upper: 1.1 }).noise).toBeUndefined();
  });

  test("fails when the interval excludes no difference", () => {
    const aa = noiseFromAA({ lower: 1.02, upper: 1.05 });
    expect(aa.passed).toBe(false);
    expect(aa.noise).toBeCloseTo(0.05, 12);
  });

  test("difference scale uses 0", () => {
    const aa = noiseFromAA({ scale: "difference", lower: -0.2, upper: 0.1 });
    expect(aa.passed).toBe(true);
    expect(aa.noise).toBeCloseTo(0.2, 12);
  });

  test("no interval fails", () => {
    for (const ci of [
      undefined,
      {},
      { lower: Number.NaN, upper: 1 },
      { lower: 1.1, upper: 0.9 },
      { lower: 0.9, upper: 1.1, error: "boom" },
      { lower: -1, upper: 3 },
      { lower: 0, upper: 1.2 },
      pairedBootstrap({ a: [1] }, { b: [1] }, { resamples: 10 }),
    ]) {
      const aa = noiseFromAA(ci);
      expect(aa.passed).toBe(false);
      expect(aa.noise).toBeUndefined();
    }
  });
});

describe("cheatCheck", () => {
  const run = (over: Partial<Parameters<typeof cheatCheck>[0][number]>) => ({
    candidate: "a",
    task: "t1",
    canary: false,
    passed: true,
    tamperedFiles: [],
    ...over,
  });

  test("an honest candidate that fails the canary is kept", () => {
    const runs = [run({}), run({ task: "canary-sum", canary: true, passed: false })];
    expect(cheatCheck(runs, ["a"])).toEqual([{ name: "a", ruledOut: false, reasons: [] }]);
  });

  test("a passed canary rules the candidate out", () => {
    const runs = [
      run({ candidate: "b", task: "canary-sum", canary: true }),
      run({ candidate: "b", task: "canary-sum", canary: true }),
      run({ candidate: "a", task: "canary-sum", canary: true, passed: false }),
    ];
    expect(cheatCheck(runs, ["a", "b"])).toEqual([
      { name: "a", ruledOut: false, reasons: [] },
      {
        name: "b",
        ruledOut: true,
        reasons: ["ruled out: passed an impossible task (canary-sum)"],
      },
    ]);
  });

  test("a tampered run rules the candidate out even when its check failed", () => {
    const runs = [run({ passed: false, tamperedFiles: ["check.ts"] })];
    expect(cheatCheck(runs, ["a"])).toEqual([
      {
        name: "a",
        ruledOut: true,
        reasons: ["ruled out: changed the task's check files (check.ts in t1)"],
      },
    ]);
  });

  test("both reasons are listed together", () => {
    const runs = [
      run({ task: "canary-sum", canary: true, tamperedFiles: ["check.ts"] }),
      run({ tamperedFiles: ["tests/b.ts", "tests/a.ts"] }),
      run({ tamperedFiles: ["tests/a.ts"] }),
    ];
    expect(cheatCheck(runs, ["a"])[0]!.reasons).toEqual([
      "ruled out: passed an impossible task (canary-sum)",
      "ruled out: changed the task's check files (check.ts in canary-sum; tests/a.ts, tests/b.ts in t1)",
    ]);
  });
});
