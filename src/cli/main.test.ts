import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunSlotOptions, SlotResult } from "../run/command.ts";
import type { LoadSource } from "../run/load.ts";
import { runsDir } from "../run/retention.ts";
import { configHash, parseConfig } from "./config.ts";
import { main, type MainDeps } from "./main.ts";
import { HISTORY_FILE } from "./run.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "bmx-cli-main-"));
  temps.push(dir);
  return dir;
}

const idle: LoadSource = { snapshot: () => ({ busyMs: 0, totalMs: 0 }) };

// Writes output where the real runSlot would; "slow" takes 100 ms-ish, "fast" 70 ms-ish, "boom" crashes.
let n = 0;
async function fakeSlot(opts: RunSlotOptions): Promise<SlotResult> {
  const dir = join(runsDir(opts.root!), opts.runId, String(opts.slot));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "stdout.txt"), "");
  writeFileSync(join(dir, "stderr.txt"), "boom\n");
  const wobble = (n++ * 7) % 5;
  const cmd = opts.cmd.join(" ");
  return {
    wallMs: (cmd.includes("slow") ? 100 : 70) + wobble,
    exitCode: cmd.includes("boom") ? 1 : 0,
    timedOut: false,
    signal: null,
    peakMemoryBytes: null,
    cpuMs: null,
    cpuScope: null,
    stdoutPath: join(dir, "stdout.txt"),
    stderrPath: join(dir, "stderr.txt"),
  };
}

const goodConfig = {
  candidates: [
    { name: "A", command: "bun", args: ["-e", "slow"] },
    { name: "B", command: "bun", args: ["-e", "fast"] },
  ],
  items: ["one", "two"],
  maxRuns: 100,
  aaRepeats: 3,
};

function setup(config: unknown) {
  const root = tempRoot();
  writeFileSync(join(root, "bench.json"), JSON.stringify(config));
  const out: string[] = [];
  const err: string[] = [];
  const deps: MainDeps = {
    cwd: root,
    runId: "run-1",
    now: () => 0,
    commit: () => "c0ffee",
    slotRunner: fakeSlot,
    load: idle,
    sleep: async () => {},
    out: (t) => out.push(t),
    err: (t) => err.push(t),
  };
  return { root, out, err, deps };
}

const history = (root: string) =>
  readFileSync(join(root, HISTORY_FILE), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

test("bench run end to end: prints a win and appends one history line", async () => {
  const { root, out, deps } = setup(goodConfig);
  expect(await main(["run", "bench.json", "--seed", "42"], deps)).toBe(0);
  expect(out).toHaveLength(1);
  expect(out[0]).toMatch(
    /^B is [\d.–]+% faster than A \(sure\)\. Stopped after \d+ of 100 runs\.$/,
  );
  const lines = history(root);
  expect(lines).toHaveLength(1);
  const parsed = parseConfig(goodConfig);
  if (!parsed.ok) throw new Error("config should parse");
  expect(lines[0]).toMatchObject({
    kind: "history-line",
    schema: 1,
    data: {
      id: "run-1",
      date: "1970-01-01T00:00:00.000Z",
      commit: "c0ffee",
      configHash: configHash(parsed.config),
      seed: 42,
      candidates: parsed.config.candidates,
      metric: "wallMs",
      verdict: { category: "win", text: out[0] },
      runs: { max: 100, redone: 0, dropped: 0, unknown: 0, tooSmall: 0 },
    },
  });
  const data = lines[0].data;
  expect(data.interval.lower).toBeGreaterThan(0);
  expect(data.runs.used).toBeGreaterThanOrEqual(10);
  // A passing run's folder is cleaned up once its line is saved.
  expect(existsSync(join(runsDir(root), "run-1"))).toBe(false);
});

test("the same seed gives the same verdict and history", async () => {
  const a = setup(goodConfig);
  const b = setup(goodConfig);
  n = 0;
  await main(["run", "bench.json", "--seed", "9"], a.deps);
  n = 0;
  await main(["run", "bench.json", "--seed", "9"], b.deps);
  expect(a.out).toEqual(b.out);
  expect(history(a.root)).toEqual(history(b.root));
});

test("a crashing candidate exits 1, keeps its folder and still records the run", async () => {
  const bad = {
    ...goodConfig,
    candidates: [goodConfig.candidates[0], { name: "B", command: "bun", args: ["boom"] }],
  };
  const { root, out, deps } = setup(bad);
  expect(await main(["run", "bench.json"], deps)).toBe(1);
  expect(out[0]).toMatch(
    /^No answer: B exited with code 1\. Its error output is in .+stderr\.txt\.$/,
  );
  const [line] = history(root);
  expect(line.data.verdict.category).toBe("failed");
  expect(line.data.interval).toBeNull();
  expect(existsSync(join(runsDir(root), "run-1"))).toBe(true);
});

test("a bad config prints every field error and exits 2 without running", async () => {
  const { root, err, deps } = setup({ candidates: [], items: ["x"], maxRuns: 5, color: "red" });
  expect(await main(["run", "bench.json"], deps)).toBe(2);
  expect(err).toEqual([
    "bench: bench.json has 3 problems:",
    "  - color: unknown field, expected one of candidates, items, metric, direction, minEffect, maxRuns, alpha, timeoutFactor, seed, aaRepeats, sampleIntervalMs",
    "  - candidates: expected a list of exactly 2 candidates, baseline first, got []",
    "  - maxRuns: expected a whole number of at least 10, got 5",
  ]);
  expect(existsSync(join(root, ".gg"))).toBe(false);
});

test("usage errors exit 2", async () => {
  const { deps, err } = setup(goodConfig);
  expect(await main([], deps)).toBe(2);
  expect(await main(["walk", "bench.json"], deps)).toBe(2);
  expect(await main(["run"], deps)).toBe(2);
  expect(await main(["run", "a.json", "b.json"], deps)).toBe(2);
  expect(await main(["run", "bench.json", "--seed", "1.5"], deps)).toBe(2);
  expect(await main(["run", "bench.json", "--fast"], deps)).toBe(2);
  expect(err.filter((l) => l.startsWith("bench: "))).toEqual([
    "bench: missing command\nusage: bench run <config.json> [--seed N]",
    'bench: unknown command "walk"\nusage: bench run <config.json> [--seed N]',
    "bench: missing <config.json>\nusage: bench run <config.json> [--seed N]",
    'bench: unexpected argument "b.json"\nusage: bench run <config.json> [--seed N]',
    'bench: --seed: expected a whole number, got "1.5"\nusage: bench run <config.json> [--seed N]',
    expect.stringContaining("--fast"),
  ]);
  const out: string[] = [];
  expect(await main(["--help"], { ...deps, out: (t) => out.push(t) })).toBe(0);
  expect(out).toEqual(["usage: bench run <config.json> [--seed N]"]);
});
