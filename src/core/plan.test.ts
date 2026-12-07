import { expect, test } from "bun:test";
import { cvOf, detectableEffect, pilotRuns, pooledCv, runsForCv } from "./plan.ts";

const opts = { z: 1.96, relativeError: 0.02 };

test("runs follow n = ceil((z·CV/e)²)", () => {
  expect(runsForCv(0.1, opts)).toBe(97);
  expect(runsForCv(0.05, { z: 1.96, relativeError: 0.05 })).toBe(4);
});

test("there is no 30-run cap, only the minimum of 3", () => {
  expect(runsForCv(0.5, opts)).toBe(2401);
  expect(runsForCv(0.001, opts)).toBe(3);
  expect(runsForCv(0.001, { ...opts, min: 1 })).toBe(1);
});

test("a zero target gives no suggestion", () => {
  expect(runsForCv(0.1, { z: 1.96, relativeError: 0 })).toBeUndefined();
});

test("detectableEffect is the inverse of runsForCv", () => {
  expect(detectableEffect(0.1, 97, 1.96)).toBeLessThanOrEqual(0.02);
  expect(detectableEffect(0.1, 96, 1.96)).toBeGreaterThan(0.02);
  expect(detectableEffect(0.5, 2401, 1.96)).toBeCloseTo(0.02, 12);
});

test("pilotRuns measures the CV from raw values", () => {
  const values = [90, 110, 90, 110];
  const cv = cvOf(values)!;
  expect(pilotRuns(values, opts)).toEqual({ cv, runs: runsForCv(cv, opts) });
});

test("too little data or a mean of 0 gives undefined", () => {
  expect(pilotRuns([], opts)).toEqual({ cv: undefined, runs: undefined });
  expect(pilotRuns([5], opts)).toEqual({ cv: undefined, runs: undefined });
  expect(pilotRuns([-1, 1], opts)).toEqual({ cv: undefined, runs: undefined });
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
