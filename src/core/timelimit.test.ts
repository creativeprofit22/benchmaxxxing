import { expect, test } from "bun:test";
import { timeLimitMs } from "./timelimit.ts";

const base = { factor: 5, ceilingMs: 600_000 };

test("no good runs and nothing remembered gives the ceiling", () => {
  expect(timeLimitMs({ ...base, goodMs: [] })).toBe(600_000);
});

test("this run's median times the factor wins over the remembered times", () => {
  expect(timeLimitMs({ ...base, goodMs: [20_000, 30_000, 40_000], rememberedMs: [1] })).toBe(
    150_000,
  );
});

test("remembered times are used before this run has any", () => {
  expect(timeLimitMs({ ...base, goodMs: [], rememberedMs: [10_000, 12_000, 14_000] })).toBe(60_000);
});

test("never under twice the slowest good run, nor under 30 s", () => {
  expect(timeLimitMs({ ...base, goodMs: [10_000, 10_000, 100_000] })).toBe(200_000);
  expect(timeLimitMs({ ...base, goodMs: [50, 60] })).toBe(30_000);
});

test("bad factor or ceiling throws", () => {
  expect(() => timeLimitMs({ goodMs: [], factor: 0, ceilingMs: 1 })).toThrow(RangeError);
  expect(() => timeLimitMs({ goodMs: [], factor: 1, ceilingMs: Number.NaN })).toThrow(RangeError);
});
