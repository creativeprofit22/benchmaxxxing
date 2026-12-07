import { expect, test } from "bun:test";
import { makeRng, seedFrom, shuffle } from "./rng.ts";

test("makeRng(42) matches the bench kit's rng.mjs exactly", () => {
  // Source: the original bench-kit rng.mjs run with seed 42.
  const r = makeRng(42);
  expect([r(), r(), r(), r()]).toEqual([
    0.6011037519201636, 0.44829055899754167, 0.8524657934904099, 0.6697340414393693,
  ]);
});

test("makeRng is repeatable and stays in [0, 1)", () => {
  const a = makeRng(123);
  const b = makeRng(123);
  for (let i = 0; i < 1000; i++) {
    const x = a();
    expect(x).toBe(b());
    expect(x).toBeGreaterThanOrEqual(0);
    expect(x).toBeLessThan(1);
  }
});

test("seedFrom is 32-bit FNV-1a", () => {
  // Source: FNV-1a published test vectors (offset basis for "", 0xe40c292c for "a").
  expect(seedFrom("")).toBe(0x811c9dc5);
  expect(seedFrom("a")).toBe(0xe40c292c);
  // Source: the original bench-kit rng.mjs.
  expect(seedFrom("seed:aa")).toBe(2405454024);
});

test("shuffle is a seeded permutation that leaves its input alone", () => {
  const input = [1, 2, 3, 4, 5, 6, 7, 8];
  const out = shuffle(input, makeRng(42));
  expect(input).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect([...out].sort((a, b) => a - b)).toEqual(input);
  expect(shuffle(input, makeRng(42))).toEqual(out);
  // Source: the original bench-kit rng.mjs shuffle with makeRng(42).
  expect(out).toEqual([3, 8, 2, 1, 7, 6, 4, 5]);
  expect(shuffle([], makeRng(1))).toEqual([]);
});
