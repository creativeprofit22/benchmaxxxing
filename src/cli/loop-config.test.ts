import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentConnector } from "../connect/agent.ts";
import { fakeAgent } from "../connect/fake-agent.ts";
import { createRegistry } from "../contract/registry.ts";
import { agentConnectors } from "../connect/connectors.ts";
import { loadLoopConfig, parseLoopConfig } from "./loop-config.ts";

const registry = createRegistry<AgentConnector>("agent connector");
registry.register(fakeAgent);
registry.register({ ...fakeAgent, name: "paid", models: ["sonnet", "opus"] });

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function project(): string {
  const d = mkdtempSync(join(tmpdir(), "bench-loop-config-"));
  temps.push(d);
  mkdirSync(join(d, "repo", "test"), { recursive: true });
  writeFileSync(join(d, "repo", "test", "speed.test.ts"), "");
  writeFileSync(
    join(d, "bench.json"),
    JSON.stringify({
      candidates: [
        { name: "best", command: "bun", args: ["run.ts", "{item}"] },
        { name: "attempt", command: "bun", args: ["run.ts", "{item}"] },
      ],
      items: ["a", "b", "c"],
    }),
  );
  mkdirSync(join(d, "task"));
  writeFileSync(
    join(d, "agent.json"),
    JSON.stringify({
      kind: "agent",
      candidates: [
        { name: "x", connector: "fake", model: "fake" },
        { name: "y", connector: "fake", model: "fake" },
      ],
      tasks: [{ id: "t", prompt: "p", files: "task", check: { command: "bun" } }],
    }),
  );
  return d;
}

const valid = {
  target: "repo",
  goal: "Make it faster.",
  editable: ["src/**/*.ts"],
  checkFiles: ["test"],
  test: { command: "bun", args: ["test"] },
  rerunFailedCommand: { command: "bun", args: ["test", "--failed-only"] },
  setup: { command: "bun", args: ["install"] },
  bench: "bench.json",
  heldOut: ["c"],
  agent: { connector: "fake", model: "fake", maxTurns: 20 },
  maxAttempts: 3,
  prune: { minTasks: 2 },
  seed: 7,
};

const parse = (over: Record<string, unknown>, dir = project()) =>
  parseLoopConfig({ ...valid, ...over }, { baseDir: dir, connectors: registry });
const errorsOf = (over: Record<string, unknown>) => {
  const r = parse(over);
  return r.ok ? [] : r.errors;
};

test("a valid loop config resolves paths, splits the items and fills in defaults", () => {
  const dir = project();
  const r = parse({}, dir);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  const { benchConfig, ...rest } = r.config;
  expect(rest).toEqual({
    target: resolve(dir, "repo"),
    goal: "Make it faster.",
    editable: ["src/**/*.ts"],
    checkFiles: ["test"],
    test: ["bun", "test"],
    rerunFailedCommand: ["bun", "test", "--failed-only"],
    setup: ["bun", "install"],
    bench: resolve(dir, "bench.json"),
    benchOverrides: [],
    tuning: ["a", "b"],
    heldOut: ["c"],
    agent: { connector: "fake", model: "fake", maxTurns: 20, timeoutMinutes: 30 },
    maxAttempts: 3,
    testTimeoutMinutes: 10,
    prune: { minTasks: 2 },
    seed: 7,
  });
  expect(benchConfig.items).toEqual(["a", "b", "c"]);
});

test.each([
  ["neither key", {}, []],
  [
    "both keys",
    { busyCheck: "before", timeoutFactor: 8 },
    ['busyCheck "before"', "timeoutFactor 8"],
  ],
  ["timeoutFactor at its default", { timeoutFactor: 5 }, ["timeoutFactor 5"]],
] as [string, Record<string, unknown>, string[]][])(
  "the bench config's override notes are kept: %s",
  (_, keys, starts) => {
    const dir = project();
    const file = join(dir, "bench.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...keys }));
    const r = parse({}, dir);
    if (!r.ok) throw new Error(r.errors.join("\n"));
    expect(r.config.benchOverrides).toHaveLength(starts.length);
    starts.forEach((s, i) =>
      expect(r.config.benchOverrides[i]).toStartWith(`${s} in the config overrides`),
    );
  },
);

test("unknown fields are errors, at the top and inside", () => {
  expect(errorsOf({ extra: 1, agent: { ...valid.agent, colour: "red" } })).toEqual([
    "extra: unknown field, expected one of target, goal, editable, checkFiles, test, rerunFailedCommand, setup, bench, heldOut, agent, maxAttempts, testTimeoutMinutes, prune, seed",
    "agent.colour: unknown field, expected one of connector, model, maxTurns, timeoutMinutes",
  ]);
});

test("held-out items must come from the bench config and leave tuning items", () => {
  expect(errorsOf({ heldOut: ["zzz"] })).toEqual([
    'heldOut[0]: expected one of the bench config\'s items (a, b, c), got "zzz"',
  ]);
  expect(errorsOf({ heldOut: ["a", "b", "c"] })).toEqual([
    "heldOut: leaves no tuning items; keep at least one bench item out of heldOut",
  ]);
  expect(errorsOf({ heldOut: [] })[0]).toMatch(/^heldOut: expected a non-empty list/);
  expect(errorsOf({ heldOut: ["a", "a"] })).toEqual([
    'heldOut[1]: expected each item only once, got "a"',
  ]);
});

test("a model tier the connector doesn't run, or an unknown tier, is refused", () => {
  expect(errorsOf({ agent: { connector: "fake", model: "opus" } })).toEqual([
    'agent.model: expected a model the "fake" connector runs ("fake"), got "opus"',
  ]);
  expect(errorsOf({ agent: { connector: "paid", model: "gpt" } })).toEqual([
    'agent.model: expected "fake", "sonnet" or "opus", got "gpt"',
  ]);
  expect(errorsOf({ agent: { connector: "nope", model: "fake" } })[0]).toMatch(
    /^agent\.connector: expected one of "fake", "paid"/,
  );
});

test("an agent bench config is refused", () => {
  expect(errorsOf({ bench: "agent.json", heldOut: ["a"] })).toContain(
    'bench: "agent.json" is an agent config; the loop needs a command config',
  );
});

test("paths, commands and numbers are checked", () => {
  const errors = errorsOf({
    target: "missing",
    editable: ["../outside"],
    checkFiles: ["../x"],
    test: { command: "" },
    maxAttempts: 0,
    testTimeoutMinutes: -1,
    prune: { pThreshold: 2 },
    seed: 1.5,
  });
  expect(errors).toEqual([
    'target: no such folder "missing"',
    'editable[0]: expected a relative glob with no "..", got "../outside"',
    'checkFiles[0]: expected a relative path inside the target, with no "..", got "../x"',
    'test.command: expected a non-empty string, got ""',
    "maxAttempts: expected a whole number of at least 1, got 0",
    "testTimeoutMinutes: expected a number of minutes above 0, got -1",
    "prune.pThreshold: expected a number from 0 to 1, got 2",
    "seed: expected a whole number, got 1.5",
  ]);
  expect(errorsOf({ checkFiles: ["nope.ts"] })).toEqual([
    'checkFiles[0]: no such file or folder "nope.ts" in the target',
  ]);
});

test("the sample loop config loads", () => {
  const r = loadLoopConfig(resolve(import.meta.dir, "../../examples/loop.sample.json"), {
    connectors: agentConnectors,
  });
  if (!r.ok) throw new Error(r.errors.join("\n"));
  expect(r.config.tuning).toEqual(["ab"]);
  expect(r.config.heldOut).toEqual(["xyz"]);
});

test("bench configs using count mode, setup, teardown or version checks are refused", () => {
  const dir = project();
  writeFileSync(
    join(dir, "fancy.json"),
    JSON.stringify({
      candidates: [
        {
          name: "best",
          command: "bun",
          args: ["run.ts"],
          version: { command: "bun", args: ["-v"], contains: "1" },
        },
        { name: "attempt", command: "bun", args: ["run.ts"] },
      ],
      items: ["a", "b", "c"],
      onFailure: "count",
      setup: { command: "bun", args: ["setup.ts"] },
      teardown: { command: "bun", args: ["down.ts"] },
    }),
  );
  const r = parse({ bench: "fancy.json" }, dir);
  expect(r.ok ? [] : r.errors).toEqual([
    'bench: "fancy.json" uses "onFailure": "count", "setup", "teardown", a candidate "version" check, which bench loop does not support; remove them from the bench config (use the loop config\'s own setup to prepare each worktree)',
  ]);
  // before/after steps are fine: the loop runs them on both sides.
  writeFileSync(
    join(dir, "steps.json"),
    JSON.stringify({
      candidates: [
        {
          name: "best",
          command: "bun",
          args: ["run.ts"],
          before: { command: "bun", args: ["warm.ts"] },
        },
        { name: "attempt", command: "bun", args: ["run.ts"] },
      ],
      items: ["a", "b", "c"],
    }),
  );
  expect(parse({ bench: "steps.json" }, dir).ok).toBe(true);
});
