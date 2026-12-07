import { describe, expect, test } from "bun:test";
import { readVersioned, stamp } from "./versioned.ts";

type V2 = { name: string; runs: number };
const opts = {
  kind: "config",
  current: 2,
  file: "bench.json",
  upgrades: { 1: (d: unknown) => ({ name: (d as { title: string }).title, runs: 1 }) },
};

describe("versioned", () => {
  test("stamp wraps data with kind and schema", () => {
    expect(stamp("config", { a: 1 }, 2)).toEqual({ kind: "config", schema: 2, data: { a: 1 } });
  });
  test("current schema reads as is, from an object or a string", () => {
    const s = stamp("config", { name: "x", runs: 3 }, 2);
    expect(readVersioned<V2>(s, opts)).toEqual({ name: "x", runs: 3 });
    expect(readVersioned<V2>(JSON.stringify(s), opts)).toEqual({ name: "x", runs: 3 });
  });
  test("schema 1 upgrades to 2", () => {
    expect(readVersioned<V2>(stamp("config", { title: "old" }, 1), opts)).toEqual({
      name: "old",
      runs: 1,
    });
  });
  test("newer schema is refused naming the file and version", () => {
    expect(() => readVersioned(stamp("config", {}, 3), opts)).toThrow(
      "bench.json is schema 3, this version reads up to 2; update benchmaxxxing",
    );
  });
  test("wrong kind, missing stamp, bad JSON and bad schema are refused", () => {
    expect(() => readVersioned(stamp("history", {}, 2), opts)).toThrow(
      "bench.json is a history file, expected config",
    );
    expect(() => readVersioned({ name: "x" }, opts)).toThrow(
      "bench.json has no {kind, schema} stamp",
    );
    expect(() => readVersioned("{nope", opts)).toThrow("bench.json is not valid JSON");
    expect(() => readVersioned({ kind: "config", schema: 1.5 }, opts)).toThrow(
      "bench.json has unknown schema 1.5",
    );
    expect(() => readVersioned({ kind: "config", schema: 0 }, opts)).toThrow("unknown schema 0");
  });
  test("a stamped file with no data field is refused naming the file", () => {
    expect(() => readVersioned({ kind: "config", schema: 2, name: "x" }, opts)).toThrow(
      'bench.json is a config file (schema 2) with no "data" field',
    );
  });
  test("a missing upgrade step is reported", () => {
    expect(() => readVersioned(stamp("config", {}, 1), { ...opts, current: 3 })).toThrow(
      "bench.json is schema 1, but no upgrade from 2 to 3 exists",
    );
  });
});
