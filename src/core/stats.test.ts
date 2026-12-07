import { describe, expect, test } from "bun:test";
import {
  bootstrapRatio,
  finite,
  flatten,
  geomean,
  hierarchicalResample,
  madZScores,
  mean,
  median,
  normalQuantile,
  pairedBootstrap,
  passAtK,
  percentile,
  stddev,
  type StatisticName,
  wilson,
  zForLevel,
} from "./stats.ts";

const Z95 = 1.959963984540054;

describe("descriptive statistics", () => {
  test("finite keeps only finite numbers", () => {
    expect(finite([1, Number.NaN, "2", Infinity, 3, undefined])).toEqual([1, 3]);
  });

  test("median", () => {
    // Source: simple-statistics v8.0.0 median([3, 1, 2]) = 2 and median([4, 1, 3, 2]) = 2.5.
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeUndefined();
    expect(median([Number.NaN])).toBeUndefined();
  });

  test("percentile is type 7 (numpy linear, R quantile type = 7)", () => {
    // Source: numpy.percentile(range(1, 11), [25, 50, 90]) and R quantile(1:10, type = 7), by hand:
    // h = (n − 1)·p, so p25 → 3 + 0.25, p90 → 9 + 0.1.
    const xs = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
    expect(percentile(xs, 25)).toBeCloseTo(3.25, 12);
    expect(percentile(xs, 50)).toBeCloseTo(5.5, 12);
    expect(percentile(xs, 90)).toBeCloseTo(9.1, 12);
    expect(percentile(xs, 0)).toBe(1);
    expect(percentile(xs, 100)).toBe(10);
    expect(percentile([], 50)).toBeUndefined();
  });

  test("mean and sample standard deviation", () => {
    // Source: textbook set 2,4,4,4,5,5,7,9: mean 5, squared deviations sum to 32, sample sd √(32/7).
    const xs = [2, 4, 4, 4, 5, 5, 7, 9];
    expect(mean(xs)).toBeCloseTo(5, 12);
    expect(stddev(xs)).toBeCloseTo(Math.sqrt(32 / 7), 12);
    expect(mean([])).toBeUndefined();
    expect(stddev([1])).toBeUndefined();
  });

  test("geomean", () => {
    // Source: by hand, ∛(1·4·16) = 4.
    expect(geomean([1, 4, 16])).toBeCloseTo(4, 12);
    expect(geomean([1, 0])).toBeUndefined();
    expect(geomean([])).toBeUndefined();
  });
});

describe("normal quantile", () => {
  test("zForLevel and normalQuantile", () => {
    // Source: standard normal tables: Φ⁻¹(0.975) = 1.959963984540054, Φ⁻¹(0.5) = 0, Φ(1) = 0.8413447460685429.
    expect(zForLevel(0.95)).toBe(Z95);
    expect(normalQuantile(0.5)).toBeCloseTo(0, 12);
    expect(normalQuantile(0.8413447460685429)).toBeCloseTo(1, 8);
    expect(normalQuantile(0.01)).toBeCloseTo(-2.3263478740408408, 8);
    expect(() => normalQuantile(1)).toThrow();
  });
});

describe("madZScores", () => {
  test("matches hyperfine's modified z-score", () => {
    // Source: simple-statistics v8.0.0 medianAbsoluteDeviation([1, 2, 3, 4, 100]) = 1 (median 3);
    // z = 0.6745·(x − median)/MAD as in hyperfine's statistics.rs.
    const z = madZScores([1, 2, 3, 4, 100]);
    const expected = [-1.349, -0.6745, 0, 0.6745, 65.4265];
    expect(z).toHaveLength(5);
    expected.forEach((e, i) => expect(z[i]).toBeCloseTo(e, 12));
  });

  test("falls back to the mean absolute deviation when MAD is 0", () => {
    // Source: by hand, [5, 5, 5, 5, 9]: MAD 0, mean absolute deviation 0.8, z = 4/(1.253314·0.8).
    const z = madZScores([5, 5, 5, 5, 9]);
    expect(z[4]).toBeCloseTo(4 / (1.253314 * 0.8), 12);
    expect(z[0]).toBe(0);
    expect(madZScores([7, 7, 7])).toEqual([0, 0, 0]);
    expect(madZScores([])).toEqual([]);
  });

  test("keeps scores parallel to the input when some values are not finite", () => {
    // Source: by hand, finite values [1, 2, 3, 100]: median 2.5, |x − 2.5| = [1.5, 0.5, 0.5, 97.5], MAD 1.
    const z = madZScores([1, Number.NaN, 2, 3, 100]);
    expect(z).toHaveLength(5);
    expect(z[1]).toBeNaN();
    expect(z[0]).toBeCloseTo(0.6745 * (1 - 2.5), 12);
    expect(z[4]).toBeCloseTo(0.6745 * (100 - 2.5), 12);
    const none = madZScores([Number.NaN, Infinity]);
    expect(none).toHaveLength(2);
    none.forEach((x) => expect(x).toBeNaN());
  });
});

describe("wilson", () => {
  test("8 of 10 at 95 %", () => {
    // Source: Wilson 1927 score interval by hand with z = 1.959963984540054:
    // centre = (0.8 + z²/20)/(1 + z²/10), half = z·√(0.016 + z²/400)/(1 + z²/10).
    const w = wilson(8, 10);
    expect(w.rate).toBe(0.8);
    expect(w.lower).toBeCloseTo(0.49016247153664183, 12);
    expect(w.upper).toBeCloseTo(0.9433178485456247, 12);
  });

  test("0 of 10 and 10 of 10 pin the end", () => {
    // Source: Wilson formula at p = 0 reduces to upper = z²/(n + z²).
    const w = wilson(0, 10);
    expect(w.lower).toBe(0);
    expect(w.upper).toBeCloseTo((Z95 * Z95) / (10 + Z95 * Z95), 12);
    expect(wilson(10, 10).upper).toBe(1);
  });

  test("invalid counts or level give undefined", () => {
    for (const [s, n, level] of [
      [1, 0, 0.95],
      [-1, 10, 0.95],
      [11, 10, 0.95],
      [1.5, 10, 0.95],
      [1, 10, 1],
      [1, 10, 0],
      [Number.NaN, 10, 0.95],
    ] as const) {
      const w = wilson(s, n, level);
      expect(w.rate).toBeUndefined();
      expect(w.lower).toBeUndefined();
      expect(w.upper).toBeUndefined();
    }
  });
});

describe("passAtK", () => {
  test("matches Chen et al. 2021", () => {
    // Source: pass@k = 1 − C(n−c, k)/C(n, k) by hand: C(3,2)/C(5,2) = 3/10 → 0.7; n=10, c=3, k=1 → 0.3.
    expect(passAtK(5, 2, 2)).toBeCloseTo(0.7, 12);
    expect(passAtK(10, 3, 1)).toBeCloseTo(0.3, 12);
    expect(passAtK(5, 0, 2)).toBe(0);
    // Source: n − c < k means every draw of k contains a pass.
    expect(passAtK(5, 4, 2)).toBe(1);
  });

  test("invalid inputs give undefined", () => {
    expect(passAtK(0, 0, 1)).toBeUndefined();
    expect(passAtK(5, 2, 6)).toBeUndefined();
    expect(passAtK(5, 6, 1)).toBeUndefined();
    expect(passAtK(5, -1, 1)).toBeUndefined();
    expect(passAtK(5, 2, 0)).toBeUndefined();
    expect(passAtK(5.5, 2, 1)).toBeUndefined();
    expect(passAtK(5, 2.5, 1)).toBeUndefined();
  });
});

describe("resampling helpers", () => {
  test("hierarchicalResample and flatten", () => {
    // Source: by hand, an rng that always returns 0 always picks the first child.
    expect(
      hierarchicalResample(
        [
          [1, 2],
          [3, 4],
        ],
        () => 0,
      ),
    ).toEqual([1, 1, 1, 1]);
    expect(flatten([[1, [2]], 3])).toEqual([1, 2, 3]);
  });
});

const BASE = [
  [10, 11, 12, 10.5],
  [10.2, 11.5, 9.8, 10.1],
];
const CAND = [
  [9, 9.5, 10, 9.2],
  [9.1, 9.8, 8.9, 9.3],
];
const REF = { a: [10, 11, 12], b: [20, 21, 19], c: [5, 5.5, 6] };
const NEW = { a: [9, 9.5, 10], b: [18, 19, 18.5], c: [5, 5.2, 4.9] };

describe("bootstrapRatio", () => {
  test("seeded result is exact", () => {
    // Source: the original bench-kit stats.mjs bootstrapRatio with the same data, resamples 1000, seed 7.
    const ci = bootstrapRatio(BASE, CAND, { resamples: 1000, seed: 7 });
    expect(ci.point).toBe(1.1189189189189188);
    expect(ci.lower).toBe(1.0470962545308096);
    expect(ci.upper).toBe(1.25);
    expect(ci.validResamples).toBe(1000);
    expect(ci.error).toBeUndefined();
  });

  test("identical constant samples give exactly [1, 1]", () => {
    const ci = bootstrapRatio([[5, 5, 5]], [[5, 5, 5]], { resamples: 200, seed: 1 });
    expect([ci.point, ci.lower, ci.upper]).toEqual([1, 1, 1]);
  });

  test("failures give no interval", () => {
    const bad = [
      bootstrapRatio(BASE, CAND, { statistic: "nope" as StatisticName }),
      bootstrapRatio(BASE, CAND, { resamples: 0 }),
      bootstrapRatio(BASE, CAND, { resamples: 1.5 }),
      bootstrapRatio(BASE, CAND, { level: 1 }),
      bootstrapRatio(BASE, CAND, {
        resamples: 10,
        statistic: () => {
          throw new Error("boom");
        },
      }),
      // Some resamples have a zero median, so the ratio is invalid for them.
      bootstrapRatio([[0, 0, 1, 2]], CAND, { resamples: 200, seed: 3 }),
      bootstrapRatio([], CAND, { resamples: 10 }),
    ];
    for (const ci of bad) {
      expect(ci.point).toBeUndefined();
      expect(ci.lower).toBeUndefined();
      expect(ci.upper).toBeUndefined();
      expect(typeof ci.error).toBe("string");
    }
  });
});

describe("pairedBootstrap", () => {
  test("seeded ratio result is exact", () => {
    // Source: the original bench-kit stats.mjs pairedBootstrap with the same data, resamples 1000, seed 7.
    const ci = pairedBootstrap(REF, NEW, { resamples: 1000, seed: 7 });
    expect(ci.point).toBe(1.1125170548636896);
    expect(ci.lower).toBe(1.0248110212771917);
    expect(ci.upper).toBe(1.2042117478280627);
    expect(ci.items).toBe(3);
    expect(ci.validResamples).toBe(1000);
  });

  test("seeded difference result is exact", () => {
    // Source: the original bench-kit stats.mjs, scale "difference", statistic "mean", resamples 1000, seed 7.
    const ci = pairedBootstrap(REF, NEW, {
      resamples: 1000,
      seed: 7,
      scale: "difference",
      statistic: "mean",
    });
    expect(ci.point).toBe(1.1555555555555557);
    expect(ci.lower).toBe(0.39999999999999974);
    expect(ci.upper).toBe(1.944444444444444);
  });

  test("lower ≤ point ≤ upper for any seed", () => {
    for (const seed of [1, 2, 3, 99]) {
      const ci = pairedBootstrap(REF, NEW, { resamples: 300, seed });
      expect(ci.lower!).toBeLessThanOrEqual(ci.point!);
      expect(ci.point!).toBeLessThanOrEqual(ci.upper!);
    }
  });

  test("identical constant samples give exactly [1, 1]", () => {
    const same = { a: [3, 3, 3], b: [8, 8] };
    const ci = pairedBootstrap(same, same, { resamples: 200, seed: 1 });
    expect([ci.point, ci.lower, ci.upper]).toEqual([1, 1, 1]);
  });

  test("failures give no interval", () => {
    const bad = [
      pairedBootstrap(REF, NEW, { statistic: "nope" as StatisticName }),
      pairedBootstrap(REF, NEW, { resamples: -5 }),
      pairedBootstrap(REF, NEW, { level: 0 }),
      pairedBootstrap(REF, NEW, { level: Number.NaN }),
      pairedBootstrap({ a: [1] }, { b: [1] }, { resamples: 10 }),
      pairedBootstrap(REF, NEW, {
        resamples: 10,
        statistic: () => {
          throw new Error("boom");
        },
      }),
      // A zero timing makes some resampled ratios invalid.
      pairedBootstrap({ a: [0, 1, 2] }, { a: [1, 1, 1] }, { resamples: 200, seed: 3 }),
    ];
    for (const ci of bad) {
      expect(ci.point).toBeUndefined();
      expect(ci.lower).toBeUndefined();
      expect(ci.upper).toBeUndefined();
      expect(typeof ci.error).toBe("string");
    }
  });
});
