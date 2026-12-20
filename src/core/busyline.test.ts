import { expect, test } from "bun:test";
import { busyLine, idleLevel, maxQuietWaitMs } from "./busyline.ts";

test("the busy line sits 25 above the idle level, between 50 and 90", () => {
  expect(busyLine(0)).toBe(50);
  expect(busyLine(20)).toBe(50);
  expect(busyLine(40)).toBe(65);
  expect(busyLine(80)).toBe(90);
  expect(busyLine(Number.NaN)).toBe(50);
});

test("the idle level is the median of the new and remembered readings", () => {
  expect(idleLevel(undefined)).toBe(0);
  expect(idleLevel(30)).toBe(30);
  expect(idleLevel(90, [10, 12, 14])).toBe(13);
  expect(idleLevel(undefined, [5, -1, 200])).toBe(5);
});

test("the quiet wait is a quarter of the usual run time, 5 to 60 s", () => {
  expect(maxQuietWaitMs(undefined)).toBe(5_000);
  expect(maxQuietWaitMs(1_000)).toBe(5_000);
  expect(maxQuietWaitMs(100_000)).toBe(25_000);
  expect(maxQuietWaitMs(1_000_000)).toBe(60_000);
});
