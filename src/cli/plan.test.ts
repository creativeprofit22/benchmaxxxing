import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pooledCv, sequentialDetectable, sequentialRunsFor } from "../core/plan.ts";
import { SEQUENTIAL_DEFAULTS } from "../core/sequential.ts";
import { stddev } from "../core/stats.ts";
import type { RunSlotOptions, SlotResult } from "../run/command.ts";
import type { LoadSource } from "../run/load.ts";
import { runsDir } from "../run/retention.ts";
import { parseConfig, type Config } from "./config.ts";
import { count, percent } from "./explain.ts";
import { main } from "./main.ts";
import { advise, explainPilot, runPilot, type PilotData } from "./plan.ts";
import { HISTORY_FILE } from "./run.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function config(over: Record<string, unknown> = {}): Config {
  const parsed = parseConfig({
    candidates: [
      { name: "A", command: "bun", args: ["-e", "slow"] },
      { name: "B", command: "bun", args: ["-e", "fast"] },
    ],
    items: ["one", "two"],
    maxRuns: 1000,
    aaRepeats: 3,
    ...over,
  });
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.config;
}

const { alpha, tuning } = SEQUENTIAL_DEFAULTS;
// A barely varies; B varies more, and its items sit far apart (which must not count as spread).
const pilot: PilotData = {
  values: {
    A: { one: [99, 101, 99, 101], two: [199, 201, 199, 201] },
    B: { one: [90, 110, 90, 110], two: [900, 1100, 900, 1100] },
  },
  diffs: [0.09, -0.1, 0.11, -0.09, 0.1, -0.11, 0.08, -0.08],
  noise: 0.005,
  redone: 0,
  unknown: 0,
  tooSmall: 0,
};
const sd = stddev(pilot.diffs)!;

test("advice sizes maxRuns by bench run's stopping rule on the paired differences", () => {
  const need = sequentialRunsFor(sd, 0.02, alpha, tuning)!;
  const { ok, text } = advise(pilot, config());
  expect(ok).toBe(true);
  expect(text).toContain("Pilot: 8 runs of A and 8 runs of B.");
  expect(text).toContain(
    [
      "| What | Spread | Pairs | Runs to see 2% | Smallest difference at maxRuns 1,000 |",
      "|---|---|---|---|---|",
      `| A | ${percent(pooledCv(pilot.values.A!)!)}% |  |  |  |`,
      `| B | ${percent(pooledCv(pilot.values.B!)!)}% |  |  |  |`,
      `| B vs A | ${percent(sd)}% | 8 | ${need} | ${percent(sequentialDetectable(sd, 1000, alpha, tuning))}% |`,
    ].join("\n"),
  );
  expect(text).toContain(`Put this in your config: "maxRuns": ${need}`);
  // The suggestion actually narrows bench run's range to the target.
  expect(sequentialDetectable(sd, need, alpha, tuning)).toBeLessThanOrEqual(0.02);
  expect(text).toContain("bench run stops as soon as the answer is clear");
  expect(text).not.toContain("same-vs-same");
  expect(text).not.toContain("re-done");
  expect(text).not.toContain("left out");
});

test("advice says how many pilot runs were re-done or left out", () => {
  const { text } = advise({ ...pilot, redone: 2, unknown: 1, tooSmall: 0 }, config());
  expect(text).toContain(
    "Pilot: 8 runs of A and 8 runs of B. Spread is how much runs vary, as a share of their average.\n" +
      "2 runs re-done because the machine was busy. 1 run had no time reading and was left out.\n",
  );
  expect(text).not.toContain("too little");
});

test("a quiet pair is still asked for at least the config minimum of 10 runs", () => {
  const quiet = { ...pilot, diffs: [0, 0, 0, 0] };
  expect(advise(quiet, config()).text).toContain('"maxRuns": 10\n');
});

test("A/A noise above minEffect raises the target", () => {
  const { text } = advise({ ...pilot, noise: 0.04 }, config());
  expect(text).toContain("measured 4% noise, more than minEffect (2%), so the advice aims at 4%");
  expect(text).toContain(`"maxRuns": ${sequentialRunsFor(sd, 0.04, alpha, tuning)}`);
});

test("minEffect 0 with no noise gives detectable sizes but no suggestion", () => {
  const { ok, text } = advise({ ...pilot, noise: 0 }, config({ minEffect: 0 }));
  expect(ok).toBe(true);
  expect(text).toContain(`| B vs A | ${percent(sd)}% | 8 | – | `);
  expect(text).toContain("minEffect is 0");
  expect(text).not.toContain('"maxRuns"');
});

test("no readings at all gives no suggestion and is not ok", () => {
  const { ok, text } = advise(
    { ...pilot, values: { A: pilot.values.A!, B: {} }, diffs: [] },
    config(),
  );
  expect(ok).toBe(false);
  expect(text).toContain("| B | unknown |");
  expect(text).toContain("| B vs A | unknown | 0 |");
  expect(text).not.toContain('"maxRuns"');
});

const idle: LoadSource = { snapshot: () => ({ busyMs: 0, totalMs: 0 }) };
function busyLoad(): LoadSource {
  let busyMs = 0;
  let totalMs = 0;
  return { snapshot: () => ({ busyMs: (busyMs += 1000), totalMs: (totalMs += 1000) }) };
}

function fakeRunner() {
  const calls: { slot: string; cmd: string }[] = [];
  let n = 0;
  const runSlot = async (opts: Omit<RunSlotOptions, "runId" | "root">): Promise<SlotResult> => {
    const cmd = opts.cmd.join(" ");
    calls.push({ slot: String(opts.slot), cmd });
    return {
      wallMs: (cmd.includes("slow") ? 100 : 70) + ((n++ * 7) % 5),
      exitCode: cmd.includes("boom") ? 1 : 0,
      timedOut: false,
      signal: null,
      peakMemoryBytes: null,
      cpuMs: null,
      cpuScope: null,
      stdoutPath: "out.txt",
      stderrPath: "err.txt",
    };
  };
  return { calls, runSlot };
}

const noSleep = async () => {};

test("the pilot measures each candidate the asked number of times after the A/A check", async () => {
  const { calls, runSlot } = fakeRunner();
  const out = await runPilot({
    config: config(),
    seed: 1,
    runs: 6,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  if (out.kind !== "ok") throw new Error(`expected ok, got ${out.kind}`);
  const sizes = Object.values(out.values).map((byItem) =>
    Object.values(byItem).reduce((s, xs) => s + xs.length, 0),
  );
  expect(sizes).toEqual([6, 6]);
  // Every measured repeat and item pairs up once: 3 repeats x 2 items.
  expect(out.diffs).toHaveLength(6);
  for (const d of out.diffs) expect(d).toBeGreaterThan(0.2);
  expect(out.noise).toBeGreaterThan(0);
  // A/A: 2 sides x 2 items x (3 + 1 warm-up); pilot: 2 candidates x 2 items x (3 + 1 warm-up).
  expect(calls.filter((c) => c.slot.startsWith("aa-"))).toHaveLength(16);
  expect(calls.filter((c) => !c.slot.startsWith("aa-"))).toHaveLength(16);
  expect(explainPilot(out, config()).ok).toBe(true);
});

test("a machine that stays busy keeps successful runs once their re-runs ran out, and says so", async () => {
  const { runSlot } = fakeRunner();
  const out = await runPilot({
    config: config(),
    seed: 1,
    runs: 6,
    runSlot,
    load: busyLoad(),
    sleep: noSleep,
  });
  expect(out.kind).toBe("ok");
  if (out.kind !== "ok") return;
  expect(out.busyKept).toBeGreaterThan(0);
  expect(explainPilot(out, config()).text).toMatch(
    /\d+ runs taken on a busy machine were kept because their re-runs ran out\./,
  );
});

test("a busy machine where the runs also fail makes the A/A check fail and the plan says so", async () => {
  const { runSlot } = fakeRunner();
  const out = await runPilot({
    config: config({
      candidates: [
        { name: "A", command: "bun", args: ["boom"] },
        { name: "B", command: "bun", args: ["fast"] },
      ],
    }),
    seed: 1,
    runs: 6,
    runSlot,
    load: busyLoad(),
    sleep: noSleep,
  });
  expect(out.kind).toBe("too-noisy");
  const { ok, text } = explainPilot(out, config());
  expect(ok).toBe(false);
  expect(text).toMatch(
    /^Can't plan: the machine is too noisy \(\d+ run\(s\) dropped because the machine stayed busy\)\. Close heavy programs and try again\.$/,
  );
});

test("a crashing candidate stops the pilot with compare's failure wording", async () => {
  const { runSlot } = fakeRunner();
  const cfg = config({
    candidates: [
      { name: "A", command: "bun", args: ["slow"] },
      { name: "B", command: "bun", args: ["boom"] },
    ],
  });
  const out = await runPilot({
    config: cfg,
    seed: 1,
    runs: 6,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  expect(explainPilot(out, cfg)).toEqual({
    ok: false,
    text: "Can't plan: B exited with code 1. Its error output is in err.txt.",
  });
});

test("bench plan never touches the config or the history", async () => {
  const root = mkdtempSync(join(tmpdir(), "bmx-cli-plan-"));
  temps.push(root);
  const file = join(root, "bench.json");
  const body = `${JSON.stringify({ ...config(), seed: undefined }, null, 2)}\n`;
  writeFileSync(file, body);
  const { runSlot } = fakeRunner();
  const out: string[] = [];
  const code = await main(["plan", "bench.json", "--runs", "4", "--seed", "3"], {
    cwd: root,
    learnDir: join(root, ".learn"),
    runId: "plan-1",
    now: () => 0,
    slotRunner: async (opts: RunSlotOptions) => {
      mkdirSync(join(runsDir(opts.root!), opts.runId, String(opts.slot)), { recursive: true });
      return runSlot(opts);
    },
    load: idle,
    sleep: noSleep,
    out: (t) => out.push(t),
    err: () => {},
  });
  expect(code).toBe(0);
  expect(out.join("\n")).toContain('"maxRuns": ');
  expect(readFileSync(file, "utf8")).toBe(body);
  expect(existsSync(join(root, HISTORY_FILE))).toBe(false);
  // A good plan cleans up its slot folder like a passing run.
  expect(existsSync(join(runsDir(root), "plan-1"))).toBe(false);
});

test("every item gets at least 2 pilot runs, so a tiny --runs still measures spread", async () => {
  const { runSlot } = fakeRunner();
  const cfg = config({ aaRepeats: 0 });
  const out = await runPilot({
    config: cfg,
    seed: 1,
    runs: 2,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  if (out.kind !== "ok") throw new Error(`expected ok, got ${out.kind}`);
  expect(Object.values(out.values.A!).map((xs) => xs.length)).toEqual([2, 2]);
  expect(advise(out, cfg).ok).toBe(true);
});

test("three candidates: one row per comparison, alpha split, and the largest need wins", () => {
  const cfg = config({
    candidates: [
      { name: "A", command: "bun", args: [] },
      { name: "M", command: "bun", args: [] },
      { name: "B", command: "bun", args: [] },
    ],
  });
  const wide = [0.2, -0.2, 0.22, -0.18, 0.2, -0.21, 0.19, -0.2];
  const three: PilotData = {
    ...pilot,
    values: { ...pilot.values, M: pilot.values.A! },
    pairs: { A: pilot.diffs, M: wide },
    failed: { A: { runs: 8, failed: 0 }, M: { runs: 8, failed: 0 }, B: { runs: 10, failed: 2 } },
  };
  const { ok, text } = advise(three, cfg);
  expect(ok).toBe(true);
  expect(text).toContain("Pilot: 8 runs of A, 8 runs of M and 8 runs of B.");
  expect(text).toContain("Failed runs, left out of the spread: B 2 of 10.");
  const needM = sequentialRunsFor(stddev(wide)!, 0.02, alpha / 2, tuning)!;
  const needA = sequentialRunsFor(sd, 0.02, alpha / 2, tuning)!;
  expect(needM).toBeGreaterThan(needA);
  expect(text).toContain(`| B vs A | ${percent(sd)}% | 8 | ${count(needA)} |`);
  expect(text).toContain(`| B vs M | ${percent(stddev(wide)!)}% | 8 | ${count(needM)} |`);
  expect(text).toContain(`Put this in your config: "maxRuns": ${needM}`);
  expect(text).toContain("between B and M");
});

test("the pilot runs every candidate and pairs yours with each rival", async () => {
  const { runSlot } = fakeRunner();
  const cfg = config({
    aaRepeats: 0,
    candidates: [
      { name: "A", command: "bun", args: ["slow"] },
      { name: "M", command: "bun", args: ["slow"] },
      { name: "B", command: "bun", args: ["fast"] },
    ],
  });
  const out = await runPilot({
    config: cfg,
    seed: 2,
    runs: 4,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  if (out.kind !== "ok") throw new Error(`expected ok, got ${out.kind}`);
  expect(Object.keys(out.values)).toEqual(["A", "M", "B"]);
  expect(out.pairs!.A).toHaveLength(4);
  expect(out.pairs!.M).toHaveLength(4);
  expect(out.diffs).toBe(out.pairs!.A!);
});

test("a failing teardown is a warning in bench plan's output and keeps the exit code", async () => {
  for (const [yours, want] of [
    ["fast", 0],
    ["boom", 1],
  ] as const) {
    const root = mkdtempSync(join(tmpdir(), "bmx-cli-plan-"));
    temps.push(root);
    const cfg = {
      ...config({
        candidates: [
          { name: "A", command: "bun", args: ["slow"] },
          { name: "B", command: "bun", args: [yours] },
        ],
      }),
      seed: undefined,
      teardown: { command: "bun", args: ["cleanup"] },
    };
    writeFileSync(join(root, "bench.json"), JSON.stringify(cfg));
    const { runSlot } = fakeRunner();
    const out: string[] = [];
    const code = await main(["plan", "bench.json", "--runs", "4", "--seed", "3"], {
      cwd: root,
      learnDir: join(root, ".learn"),
      runId: "plan-1",
      now: () => 0,
      slotRunner: async (opts: RunSlotOptions) => {
        const r = await runSlot(opts);
        return opts.slot === "teardown" ? { ...r, exitCode: 1 } : r;
      },
      load: idle,
      sleep: noSleep,
      out: (t) => out.push(t),
      err: (t) => out.push(t),
    });
    expect(code).toBe(want);
    expect(out.join("\n")).toContain('Warning: teardown "bun cleanup" exited with code 1');
  }
});
