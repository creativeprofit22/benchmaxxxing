import { expect, test } from "bun:test";
import { cvOf, pooledCv, sequentialDetectable, sequentialRunsFor } from "./plan.ts";
import { sequentialHalfwidth, SEQUENTIAL_DEFAULTS } from "./sequential.ts";

const { alpha, tuning, minRuns } = SEQUENTIAL_DEFAULTS;

test("sequentialRunsFor returns the first n whose half-width fits the target", () => {
  for (const [sd, target] of [
    [0.073, 0.02],
    [0.1, 0.02],
    [0.5, 0.02],
    [0.03, 0.01],
    [0.2, 0.05],
  ] as const) {
    const n = sequentialRunsFor(sd, target, alpha, tuning)!;
    expect(n).toBeGreaterThan(minRuns);
    expect(sequentialHalfwidth(sd * sd, n, alpha, tuning)).toBeLessThanOrEqual(target);
    expect(sequentialHalfwidth(sd * sd, n - 1, alpha, tuning)).toBeGreaterThan(target);
  }
});

test("the stopping rule needs more runs than the fixed-n formula would suggest", () => {
  // CV 7.3% at 2%: the fixed formula ceil((1.96·0.073/0.02)²) says 52.
  expect(sequentialDetectable(0.073, 52, alpha, tuning)).toBeGreaterThan(0.02);
  expect(sequentialRunsFor(0.073, 0.02, alpha, tuning)!).toBeGreaterThan(52);
});

test("a quiet difference still asks for minRuns, and a zero target gives no suggestion", () => {
  expect(sequentialRunsFor(0, 0.02, alpha, tuning)).toBe(minRuns);
  expect(sequentialRunsFor(0.001, 0.02, alpha, tuning)).toBe(minRuns);
  expect(sequentialRunsFor(0.1, 0, alpha, tuning)).toBeUndefined();
  expect(sequentialRunsFor(Number.NaN, 0.02, alpha, tuning)).toBeUndefined();
});

test("sequentialDetectable is bench run's half-width", () => {
  expect(sequentialDetectable(0.1, 200, alpha, tuning)).toBe(
    sequentialHalfwidth(0.01, 200, alpha, tuning),
  );
});

test("too little data or a mean of 0 gives undefined", () => {
  expect(cvOf([])).toBeUndefined();
  expect(cvOf([5])).toBeUndefined();
  expect(cvOf([-1, 1])).toBeUndefined();
  expect(pooledCv({})).toBeUndefined();
  expect(pooledCv({ a: [1] })).toBeUndefined();
});

test("pooledCv ignores how far apart items are", () => {
  const small = [9, 11, 9, 11];
  const big = [900, 1100, 900, 1100];
  expect(pooledCv({ small, big })).toBeCloseTo(cvOf(small)!, 12);
  // Pooling the raw values would count the item gap as noise.
  expect(cvOf([...small, ...big])!).toBeGreaterThan(0.5);
  expect(pooledCv({ a: [1, 1], b: [9, 11] })).toBeCloseTo(Math.sqrt(cvOf([9, 11])! ** 2 / 2), 12);
});
