import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DEFAULTS, configHash, loadConfig, normaliseConfig, parseConfig } from "./config.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const minimal = {
  candidates: [
    { name: "A", command: "bun", args: ["a.ts", "{item}"] },
    { name: "B", command: "bun" },
  ],
  items: ["x"],
};

const errorsOf = (raw: unknown): string[] => {
  const r = parseConfig(raw);
  return r.ok ? [] : r.errors;
};

test("a minimal config gets every default", () => {
  const r = parseConfig(minimal);
  expect(r).toEqual({
    ok: true,
    config: {
      candidates: [
        { name: "A", command: "bun", args: ["a.ts", "{item}"] },
        { name: "B", command: "bun", args: [] },
      ],
      items: ["x"],
      ...CONFIG_DEFAULTS,
    },
  });
});

test("every field can be set", () => {
  const r = parseConfig({
    ...minimal,
    metric: "peakMemoryBytes",
    direction: "higher",
    minEffect: 0,
    maxRuns: 10,
    alpha: 0.01,
    timeoutFactor: 2.5,
    seed: 7,
    aaRepeats: 0,
    sampleIntervalMs: 25,
  });
  expect(r.ok).toBe(true);
  if (r.ok) {
    expect(r.config).toMatchObject({
      direction: "higher",
      minEffect: 0,
      maxRuns: 10,
      alpha: 0.01,
      timeoutFactor: 2.5,
      seed: 7,
      aaRepeats: 0,
      sampleIntervalMs: 25,
      metric: "peakMemoryBytes",
    });
  }
});

test("a non-object config is one error", () => {
  expect(errorsOf([1])).toEqual(["config: expected a JSON object, got [1]"]);
});

test("each bad field names the field and the expected value", () => {
  const cases: [string, unknown, string][] = [
    [
      "metric",
      "cpu-time",
      'metric: expected "wallMs", "cpuMs", "peakMemoryBytes" or the name of a number the command prints as "BENCH <name>=<number>" (a letter, then letters, digits or _), got "cpu-time"',
    ],
    [
      "onFailure",
      "skip",
      'onFailure: expected "stop" (a failed run stops the comparison) or "count" (failed runs are counted), got "skip"',
    ],
    [
      "sampleIntervalMs",
      5,
      "sampleIntervalMs: expected a whole number of milliseconds, at least 10, got 5",
    ],
    [
      "sampleIntervalMs",
      12.5,
      "sampleIntervalMs: expected a whole number of milliseconds, at least 10, got 12.5",
    ],
    ["direction", "up", 'direction: expected "lower" or "higher", got "up"'],
    ["minEffect", -0.1, "minEffect: expected a number of at least 0 (0.02 means 2%), got -0.1"],
    ["maxRuns", 9, "maxRuns: expected a whole number of at least 10, got 9"],
    ["maxRuns", 10.5, "maxRuns: expected a whole number of at least 10, got 10.5"],
    [
      "alpha",
      1,
      "alpha: expected a number between 0 and 1, not including either (0.05 means 95% sure), got 1",
    ],
    ["timeoutFactor", 0, "timeoutFactor: expected a number above 0, got 0"],
    ["seed", "1", 'seed: expected a whole number, got "1"'],
    [
      "aaRepeats",
      -1,
      "aaRepeats: expected a whole number of at least 0 (0 skips the noise check), got -1",
    ],
  ];
  for (const [field, value, message] of cases) {
    expect(errorsOf({ ...minimal, [field]: value })).toEqual([message]);
  }
});

test("candidate and item errors point at the exact entry", () => {
  expect(errorsOf({ ...minimal, candidates: [minimal.candidates[0]] })).toEqual([
    'candidates: expected a list of 2 to 8 candidates, yours last, got [{"name":"A","command":"bun","args":["a.ts","{item}"]}]',
  ]);
  expect(
    errorsOf({
      ...minimal,
      candidates: [{ name: "", command: 3, args: [1], extra: true }, "B"],
    }),
  ).toEqual([
    "candidates[0].extra: unknown field, expected one of name, command, args, before, after, version",
    'candidates[0].name: expected a non-empty string, got ""',
    "candidates[0].command: expected a non-empty string, got 3",
    "candidates[0].args: expected a list of strings, got [1]",
    'candidates[1]: expected an object like {"name": "A", "command": "bun", "args": []}, got "B"',
  ]);
  expect(
    errorsOf({ ...minimal, candidates: [minimal.candidates[1], minimal.candidates[1]] }),
  ).toEqual(['candidates[1].name: expected a name different from candidates[0].name, got "B"']);
  expect(errorsOf({ ...minimal, items: [] })).toEqual([
    "items: expected a non-empty list of strings, got []",
  ]);
  expect(errorsOf({ ...minimal, items: ["a", "", "a"] })).toEqual([
    'items[1]: expected a non-empty string, got ""',
    'items[2]: expected each item only once, got "a"',
  ]);
});

test("unknown keys are rejected and all errors are collected", () => {
  expect(errorsOf({ ...minimal, maxruns: 5, direction: 1 })).toEqual([
    "maxruns: unknown field, expected one of candidates, items, metric, direction, minEffect, maxRuns, alpha, timeoutFactor, seed, aaRepeats, sampleIntervalMs, onFailure, busyCheck, setup, teardown, rivals",
    'direction: expected "lower" or "higher", got 1',
  ]);
});

test("loadConfig reports unreadable files and bad JSON with the path", () => {
  const dir = mkdtempSync(join(tmpdir(), "bmx-config-"));
  temps.push(dir);
  const missing = join(dir, "missing.json");
  expect(loadConfig(missing)).toEqual({
    ok: false,
    errors: [`${missing}: cannot read the file (ENOENT)`],
  });
  const broken = join(dir, "broken.json");
  writeFileSync(broken, "{");
  const r = loadConfig(broken);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.errors[0]).toStartWith(`${broken}: expected valid JSON, got a parse error`);
  const good = join(dir, "good.json");
  writeFileSync(good, JSON.stringify(minimal));
  expect(loadConfig(good).ok).toBe(true);
});

test("the hash ignores key order and written-out defaults but not real changes", () => {
  const parsed = (raw: unknown) => {
    const r = parseConfig(raw);
    if (!r.ok) throw new Error(r.errors.join("\n"));
    return r.config;
  };
  const a = parsed(minimal);
  const b = parsed({ maxRuns: 1000, items: ["x"], candidates: minimal.candidates, alpha: 0.05 });
  expect(JSON.stringify(normaliseConfig(b))).toBe(JSON.stringify(normaliseConfig(a)));
  expect(configHash(b)).toBe(configHash(a));
  expect(configHash(a)).toMatch(/^[0-9a-f]{64}$/);
  expect(configHash(parsed({ ...minimal, minEffect: 0.03 }))).not.toBe(configHash(a));
  expect(configHash(parsed({ ...minimal, seed: 1 }))).not.toBe(configHash(a));
});

test('the old metric name "wall-time" still reads as wallMs', () => {
  const r = parseConfig({ ...minimal, metric: "wall-time" });
  expect(r.ok && r.config.metric).toBe("wallMs");
  const plain = parseConfig(minimal);
  if (r.ok && plain.ok) expect(configHash(r.config)).toBe(configHash(plain.config));
});

test("cpuMs is accepted as a metric", () => {
  const r = parseConfig({ ...minimal, metric: "cpuMs" });
  expect(r.ok && r.config.metric).toBe("cpuMs");
});

test("rivals are optional, checked by field, and never change the config hash", () => {
  const rivals = [{ name: "esbuild", registry: "npm", package: "esbuild", pinned: "0.25.0" }];
  const withRivals = parseConfig({ ...minimal, rivals });
  const without = parseConfig(minimal);
  expect(withRivals.ok && withRivals.config.rivals).toEqual(rivals as never);
  expect(without.ok && "rivals" in without.config).toBe(false);
  if (!withRivals.ok || !without.ok) throw new Error("expected valid configs");
  expect(configHash(withRivals.config)).toBe(configHash(without.config));
  expect(errorsOf({ ...minimal, rivals: [{ ...rivals[0], pinned: "latest" }] })).toEqual([
    'rivals[0].pinned: expected an exact version like "1.2.3", got "latest"',
  ]);
});

test("up to 8 candidates with unique names; steps, version, setup and teardown are checked", () => {
  const c = (name: string) => ({ name, command: "bun" });
  const r = parseConfig({
    ...minimal,
    candidates: [
      { ...c("pw"), version: { command: "bun", args: ["-v"], contains: "1.2" } },
      { ...c("ab"), before: { command: "bun", args: ["warm.ts", "{item}"] } },
      { ...c("me"), after: { command: "rm" } },
    ],
    metric: "actionMs",
    onFailure: "count",
    setup: { command: "bun", args: ["setup.ts"] },
    teardown: { command: "bun", args: ["down.ts"] },
  });
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.config.candidates.map((x) => x.name)).toEqual(["pw", "ab", "me"]);
  expect(r.config.candidates[0]!.version).toEqual({
    command: "bun",
    args: ["-v"],
    contains: "1.2",
  });
  expect(r.config.candidates[1]!.before).toEqual({ command: "bun", args: ["warm.ts", "{item}"] });
  expect(r.config.candidates[2]!.after).toEqual({ command: "rm", args: [] });
  expect(r.config).toMatchObject({ metric: "actionMs", onFailure: "count" });
  expect(r.config.setup).toEqual({ command: "bun", args: ["setup.ts"] });

  const nine = Array.from({ length: 9 }, (_, i) => c(`c${i}`));
  expect(errorsOf({ ...minimal, candidates: nine })[0]).toStartWith(
    "candidates: expected a list of 2 to 8 candidates, yours last",
  );
  expect(errorsOf({ ...minimal, candidates: [c("a"), c("b"), c("a")] })).toEqual([
    'candidates[2].name: expected a name different from candidates[0].name, got "a"',
  ]);
  expect(
    errorsOf({
      ...minimal,
      candidates: [
        { ...c("a"), version: { command: "x" } },
        { ...c("b"), before: { cmd: "x" } },
      ],
      setup: "bun",
    }),
  ).toEqual([
    "candidates[0].version.contains: expected the non-empty text the version output must contain, got nothing",
    "candidates[1].before.cmd: unknown field, expected one of command, args",
    "candidates[1].before.command: expected a non-empty string, got nothing",
    'setup: expected an object like {"command": "bun", "args": ["build.ts"]}, got "bun"',
  ]);
});

test("old configs keep their hash; the new keys change it only when set", () => {
  const parsed = (raw: unknown) => {
    const r = parseConfig(raw);
    if (!r.ok) throw new Error(r.errors.join("\n"));
    return r.config;
  };
  const a = parsed(minimal);
  // Pinned: the hash of the minimal config before candidates, steps and onFailure grew.
  expect(JSON.stringify(normaliseConfig(a))).toBe(
    '{"candidates":[{"name":"A","command":"bun","args":["a.ts","{item}"]},{"name":"B","command":"bun","args":[]}],"items":["x"],"metric":"wallMs","direction":"lower","minEffect":0.02,"maxRuns":1000,"alpha":0.05,"timeoutFactor":5,"aaRepeats":5,"sampleIntervalMs":50}',
  );
  expect(configHash(parsed({ ...minimal, onFailure: "stop" }))).toBe(configHash(a));
  expect(configHash(parsed({ ...minimal, onFailure: "count" }))).not.toBe(configHash(a));
  expect(configHash(parsed({ ...minimal, busyCheck: "before-and-during" }))).toBe(configHash(a));
  expect(configHash(parsed({ ...minimal, busyCheck: "before" }))).not.toBe(configHash(a));
  expect(configHash(parsed({ ...minimal, setup: { command: "x" } }))).not.toBe(configHash(a));
  const withStep = {
    ...minimal,
    candidates: [minimal.candidates[0], { ...minimal.candidates[1], before: { command: "x" } }],
  };
  expect(configHash(parsed(withStep))).not.toBe(configHash(a));
});

test("busyCheck takes before or before-and-during", () => {
  const r = parseConfig({ ...minimal, busyCheck: "before" });
  expect(r.ok && r.config.busyCheck).toBe("before");
  expect(errorsOf({ ...minimal, busyCheck: "never" })[0]).toStartWith("busyCheck: expected");
});
