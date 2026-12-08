import { expect, test } from "bun:test";
import type { Config } from "./config.ts";
import { loopBenchConfig } from "./loop.ts";

test("the loop runs the first candidate's command and before/after steps on both sides", () => {
  const bench: Config = {
    candidates: [
      {
        name: "mine",
        command: "bun",
        args: ["run.ts", "{item}"],
        before: { command: "bun", args: ["build.ts"] },
        after: { command: "bun", args: ["clean.ts"] },
      },
      { name: "other", command: "node", args: [] },
    ],
    items: ["a", "b"],
    metric: "wallMs",
    direction: "lower",
    minEffect: 0.02,
    maxRuns: 100,
    alpha: 0.05,
    timeoutFactor: 5,
    aaRepeats: 0,
    sampleIntervalMs: 50,
  };
  const c = loopBenchConfig(bench, ["a"], "/best", "/try", 3);
  expect(c.items).toEqual(["a"]);
  expect(c.candidates).toEqual([
    {
      name: "best",
      command: "bun",
      args: ["run.ts", "{item}"],
      cwd: "/best",
      before: { command: "bun", args: ["build.ts"] },
      after: { command: "bun", args: ["clean.ts"] },
    },
    {
      name: "attempt-3",
      command: "bun",
      args: ["run.ts", "{item}"],
      cwd: "/try",
      before: { command: "bun", args: ["build.ts"] },
      after: { command: "bun", args: ["clean.ts"] },
    },
  ]);
  const plain = loopBenchConfig(
    { ...bench, candidates: [{ name: "x", command: "bun", args: [] }, bench.candidates[1]!] },
    ["a"],
    "/b",
    "/t",
    1,
  );
  expect(plain.candidates[0]).toEqual({ name: "best", command: "bun", args: [], cwd: "/b" });
});
