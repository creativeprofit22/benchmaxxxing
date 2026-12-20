import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commandKey,
  learnDir,
  learnedStore,
  LEARNED_FILE,
  MAX_TIMES,
  measureIdle,
  mergeLearned,
  readLearned,
  writeLearned,
} from "./learned.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "bmx-learned-"));
  temps.push(dir);
  return dir;
}

const key = commandKey("bun", ["x.ts", "{item}"], "a");

test("the command key depends on command, args and item only", () => {
  expect(key).toMatch(/^[0-9a-f]{64}$/);
  expect(commandKey("bun", ["x.ts", "{item}"], "a")).toBe(key);
  expect(commandKey("bun", ["x.ts", "{item}"], "b")).not.toBe(key);
  expect(commandKey("bun", ["y.ts", "{item}"], "a")).not.toBe(key);
});

test("the folder comes from BENCH_LEARN_DIR, else ~/.gg/bench", () => {
  expect(learnDir({ BENCH_LEARN_DIR: "/x/y" })).toBe("/x/y");
  expect(learnDir({})).toEndWith(join(".gg", "bench"));
});

test("a missing or broken file means starting blind", () => {
  const dir = temp();
  expect(readLearned(dir)).toEqual({ idle: [], commands: {} });
  writeFileSync(join(dir, LEARNED_FILE), "{not json");
  expect(readLearned(dir)).toEqual({ idle: [], commands: {} });
  writeFileSync(join(dir, LEARNED_FILE), JSON.stringify({ kind: "bench-learned", schema: 99 }));
  expect(readLearned(dir)).toEqual({ idle: [], commands: {} });
});

test("bad entries are left out, good ones kept", () => {
  const dir = temp();
  writeFileSync(
    join(dir, LEARNED_FILE),
    JSON.stringify({
      kind: "bench-learned",
      schema: 1,
      data: {
        idle: [10, -5, 300, "x"],
        commands: { nope: {}, [key]: { times: [5, -1, "a"], quietRuns: 2, busyDuring: 9 } },
      },
    }),
  );
  expect(readLearned(dir)).toEqual({
    idle: [10],
    commands: { [key]: { times: [5], quietRuns: 2, busyDuring: 2, calmMs: [] } },
  });
});

test("writes merge with what is already there and keep only the last 50 times", () => {
  const dir = temp();
  const add = (times: number[]) => ({
    idle: [12],
    commands: { [key]: { times, quietRuns: times.length, busyDuring: 1, calmMs: [250] } },
  });
  expect(writeLearned(dir, add([1, 2, 3]))).toBe(true);
  expect(writeLearned(dir, add(Array.from({ length: 60 }, (_, i) => 100 + i)))).toBe(true);
  const got = readLearned(dir);
  expect(got.idle).toEqual([12, 12]);
  expect(got.commands[key]!.times).toHaveLength(MAX_TIMES);
  expect(got.commands[key]!.times.at(-1)).toBe(159);
  expect(got.commands[key]!.quietRuns).toBe(63);
  expect(got.commands[key]!.busyDuring).toBe(2);
  // No temp files are left behind.
  expect(readdirSync(dir)).toEqual([LEARNED_FILE]);
  expect(JSON.parse(readFileSync(join(dir, LEARNED_FILE), "utf8")).kind).toBe("bench-learned");
});

test("merging is pure and keeps both sides", () => {
  const a = {
    idle: [1],
    commands: { [key]: { times: [1], quietRuns: 1, busyDuring: 0, calmMs: [] } },
  };
  const b = { idle: [2], commands: {} };
  expect(mergeLearned(a, b)).toEqual({
    idle: [1, 2],
    commands: { [key]: { times: [1], quietRuns: 1, busyDuring: 0, calmMs: [] } },
  });
  expect(a.idle).toEqual([1]);
});

test("the store reads once, collects, and flushes only what is new", () => {
  const dir = temp();
  const one = learnedStore(dir);
  one.idle(20);
  one.time(key, 1500);
  one.during(key, true);
  one.calm(key, 750);
  one.flush();
  one.flush();
  const learned = {
    idle: [20],
    commands: { [key]: { times: [1500], quietRuns: 1, busyDuring: 1, calmMs: [750] } },
  };
  // The flushing store sees its own batch once, and a new store reads the same from disk.
  expect(one.memory).toEqual(learned);
  const two = learnedStore(dir);
  expect(two.memory).toEqual(learned);
  two.time(key, 1600);
  two.flush();
  expect(two.memory.commands[key]?.times).toEqual([1500, 1600]);
  expect(readLearned(dir).commands[key]?.times).toEqual([1500, 1600]);
});

test("a store without a folder keeps what it flushed in memory and writes nothing", () => {
  const blind = learnedStore(undefined);
  const seen = blind.memory;
  blind.time(key, 1);
  expect(blind.memory.commands[key]).toBeUndefined();
  blind.flush();
  expect(blind.memory).toBe(seen);
  expect(blind.memory.commands[key]?.times).toEqual([1]);
});

test("idle is the busy share over the measured stretch", async () => {
  let t = 0;
  const load = { snapshot: () => ((t += 1000), { busyMs: t * 0.3, totalMs: t }) };
  const slept: number[] = [];
  expect(await measureIdle(load, async (ms) => void slept.push(ms))).toBeCloseTo(30);
  expect(slept).toEqual([2000]);
});
