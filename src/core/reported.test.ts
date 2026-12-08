import { expect, test } from "bun:test";
import { parseReported, REPORTED_NAME } from "./reported.ts";

test("reads BENCH name=value lines; the last one for a name wins", () => {
  const text =
    "hello\nBENCH actionMs=9.5\r\nBENCH heapBytes=1e6\nnoise BENCH x=1\nBENCH actionMs=8\n";
  expect(parseReported(text)).toEqual({ actionMs: 8, heapBytes: 1_000_000 });
});

test("ignores bad names and non-numbers", () => {
  expect(parseReported("BENCH 1x=3\nBENCH y=abc\nBENCH z=\nBENCH w=Infinity\nBENCH  v=-2")).toEqual(
    {
      v: -2,
    },
  );
  expect(parseReported("")).toEqual({});
});

test("name rule", () => {
  expect(REPORTED_NAME.test("actionMs")).toBe(true);
  expect(REPORTED_NAME.test("a_1")).toBe(true);
  expect(REPORTED_NAME.test("_a")).toBe(false);
  expect(REPORTED_NAME.test("a-b")).toBe(false);
});
