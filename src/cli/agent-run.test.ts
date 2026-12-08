import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConnector, TaskResult } from "../connect/agent.ts";
import { createFakeAgent, fakeAgent } from "../connect/fake-agent.ts";
import { createRegistry } from "../contract/registry.ts";
import type { RunSlotOptions, SlotResult } from "../run/command.ts";
import { parseAgentConfig } from "./agent-config.ts";
import { driveAgentRun, formatCost, formatDuration, tallyFor, tallyText } from "./agent-run.ts";
import { executeRun, readHistory } from "./run.ts";

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "bench-agent-run-"));
  temps.push(d);
  return d;
};

// Check "answer-is-ok" passes when answer.txt in the work folder says ok; no process starts.
const slotRunner = async (opts: RunSlotOptions): Promise<SlotResult> => {
  const dir = join(opts.root!, ".gg", "runs", opts.runId, String(opts.slot));
  mkdirSync(dir, { recursive: true });
  const file = join(opts.cwd ?? ".", "answer.txt");
  const answer = existsSync(file) ? readFileSync(file, "utf8") : null;
  // "answer-matches" passes when answer.txt equals the task's check file, check.txt.
  const expected =
    opts.cmd[0] === "answer-matches" ? readFileSync(join(opts.cwd!, "check.txt"), "utf8") : "ok";
  const ok = answer === expected;
  // "no-such-check" mimics a program that is not on PATH: runSlot's never-started shape.
  const missing = opts.cmd[0] === "no-such-check";
  writeFileSync(join(dir, "stdout.txt"), "");
  writeFileSync(join(dir, "stderr.txt"), missing ? "spawn no-such-check ENOENT\n" : "");
  return {
    wallMs: 1,
    exitCode: missing ? null : ok ? 0 : 1,
    timedOut: false,
    signal: null,
    peakMemoryBytes: null,
    cpuMs: null,
    cpuScope: null,
    stdoutPath: join(dir, "stdout.txt"),
    stderrPath: join(dir, "stderr.txt"),
  };
};

const setup = (agents: AgentConnector[] = [fakeAgent], extra: object = {}) => {
  const dir = temp();
  mkdirSync(join(dir, "task"));
  writeFileSync(join(dir, "task", "answer.txt"), "not yet");
  writeFileSync(join(dir, "solver.md"), '@fake {"write": {"answer.txt": "ok"}, "tokens": 1000}');
  writeFileSync(join(dir, "idle.md"), '@fake {"tokens": 400}');
  const registry = createRegistry<AgentConnector>("agent connector");
  for (const a of agents) registry.register(a);
  const r = parseAgentConfig(
    {
      kind: "agent",
      candidates: [
        {
          name: "baseline",
          connector: agents[0]!.name,
          model: "fake",
          instructions: { file: "idle.md", as: "agents-md" },
        },
        {
          name: "solver",
          connector: agents[0]!.name,
          model: "fake",
          instructions: { file: "solver.md", as: "prompt" },
        },
      ],
      tasks: [
        { id: "t1", prompt: "Write ok.", files: "task", check: { command: "answer-is-ok" } },
        { id: "t2", prompt: "Write ok again.", files: "task", check: { command: "answer-is-ok" } },
      ],
      repeats: 2,
      ...extra,
    },
    { baseDir: dir, connectors: registry },
  );
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return { dir, registry, config: r.config, tempBase: join(dir, "tmp") };
};

const run = async (s: ReturnType<typeof setup>, seed = 1) => {
  const logs: string[] = [];
  const report = await executeRun(
    { root: s.dir, runId: `run-${seed}`, slotRunner, commit: () => null, log: (m) => logs.push(m) },
    (ctx) =>
      driveAgentRun(
        {
          config: s.config,
          configHash: "h".repeat(64),
          seed,
          root: s.dir,
          connectors: s.registry,
          tempBase: s.tempBase,
          log: (m) => logs.push(m),
        },
        ctx,
      ),
  );
  return { report, logs };
};

test("runs every candidate on every task for each repeat and tallies the checks", async () => {
  const s = setup();
  const { report, logs } = await run(s);
  expect(report.ok).toBe(true);
  expect(report.record.verdict).toEqual({
    category: "tally",
    text:
      "Tally, not a sure answer: solver passed 4 of 4 checks, baseline passed 0 of 4. " +
      "Median time 0.0 s vs 0.0 s. " +
      "Tokens and estimated cost (information only): solver 4,000 tokens, $0.01; baseline 1,600 tokens, $0.0048.",
  });
  expect(logs.filter((l) => l.startsWith("bench: ")).length).toBe(8);
  expect(logs[0]).toMatch(
    /^bench: 1\/8 (solver|baseline) on t[12]: (passed|failed), [01] files? changed$/,
  );
  // The temp work folders are gone; like any passed run, .gg/runs/run-1 goes once its line is saved.
  expect(existsSync(join(s.tempBase, "run-1"))).toBe(false);
});

test("the history line says it is an agent tally", async () => {
  const s = setup();
  await run(s, 3);
  const [line] = readHistory(s.dir);
  expect(line).toMatchObject({
    kind: "agent",
    configHash: "h".repeat(64),
    seed: 3,
    candidates: [
      {
        name: "baseline",
        connector: "fake",
        model: "fake",
        instructions: { file: "idle.md", as: "agents-md" },
      },
      {
        name: "solver",
        connector: "fake",
        model: "fake",
        instructions: { file: "solver.md", as: "prompt" },
      },
    ],
    verdict: { category: "tally" },
    tally: [
      { name: "baseline", runs: 4, passed: 0, tokens: 1600 },
      { name: "solver", runs: 4, passed: 4, tokens: 4000 },
    ],
  });
  expect(line).not.toHaveProperty("metric");
});

test("the same seed gives the same order", async () => {
  const order = async (seed: number) =>
    (await run(setup(), seed)).logs
      .filter((l) => l.startsWith("bench: "))
      .map((l) => l.split(":")[1]);
  expect(await order(5)).toEqual(await order(5));
});

test("an agent that cannot start stops the run with no tally", async () => {
  const broken = { ...createFakeAgent(() => ({ cannotStart: true })), name: "broken" };
  const s = setup([broken]);
  const { report } = await run(s);
  expect(report.ok).toBe(false);
  expect(report.record.verdict.category).toBe("failed");
  expect(report.record.verdict.text).toMatch(
    /^No tally: (baseline|solver) could not start on task t[12] \(the fake agent was scripted not to start\)\.$/,
  );
  expect(readHistory(s.dir)[0]).toMatchObject({ kind: "agent", verdict: { category: "failed" } });
  // A failed run keeps its folder, transcript included.
  expect(existsSync(join(s.dir, ".gg", "runs", "run-1", "0", "agent", "transcript.txt"))).toBe(
    true,
  );
});

test("timeouts count as failed checks and are noted", async () => {
  const slow = {
    ...createFakeAgent((i) =>
      i.prompt.includes("again")
        ? { timeout: true, tokens: 5 }
        : { write: { "answer.txt": "ok" }, tokens: 5 },
    ),
    name: "slow",
  };
  const { report } = await run(setup([slow]));
  expect(report.record.verdict.text).toContain(
    "solver passed 2 of 4 checks, baseline passed 2 of 4.",
  );
  expect(report.record.verdict.text).toContain(
    "Counted as failed checks where the check failed: solver had 2 agent timeouts; baseline had 2 agent timeouts.",
  );
});

const result = (over: Partial<TaskResult>): TaskResult => ({
  passed: true,
  tokens: 100,
  costUsd: 0.5,
  wallMs: 60_000,
  filesChanged: [],
  tamperedFiles: [],
  tampered: false,
  transcriptPath: "t",
  agentStarted: true,
  agentExit: 0,
  agentTimedOut: false,
  checkTimedOut: false,
  checkStarted: true,
  ...over,
});

test("tally maths: median time, partial and unknown usage, error exits", () => {
  const outcomes = [
    { candidate: "a", task: "t", result: result({ wallMs: 120_000 }) },
    {
      candidate: "a",
      task: "t",
      result: result({ wallMs: 60_000, passed: false, agentExit: 1, tokens: null }),
    },
    { candidate: "a", task: "t", result: result({ wallMs: 240_000, costUsd: null }) },
    { candidate: "b", task: "t", result: result({ tokens: null, costUsd: null, passed: false }) },
  ];
  const a = tallyFor("a", outcomes);
  expect(a).toEqual({
    name: "a",
    runs: 3,
    passed: 2,
    medianWallMs: 120_000,
    tokens: 200,
    unknownTokenRuns: 1,
    costUsd: 1,
    unknownCostRuns: 1,
    agentTimeouts: 0,
    agentErrors: 1,
    checkTimeouts: 0,
  });
  expect(tallyText(a, tallyFor("b", outcomes))).toBe(
    "Tally, not a sure answer: a passed 2 of 3 checks, b passed 0 of 1. Median time 2.0 min vs 1.0 min. " +
      "Tokens and estimated cost (information only): a 200 tokens (1 run unknown), $1.00 (1 run unknown); b tokens unknown, cost unknown. " +
      "Counted as failed checks where the check failed: a had 1 agent exit with an error.",
  );
  expect(formatDuration(12_340)).toBe("12.3 s");
  expect(formatCost(1.2)).toBe("$1.20");
  expect(formatCost(0.0045)).toBe("$0.0045");
});

test("a check that cannot start stops the run with no tally", async () => {
  const s = setup([fakeAgent], {
    tasks: [{ id: "t1", prompt: "Write ok.", files: "task", check: { command: "no-such-check" } }],
  });
  const { report } = await run(s);
  expect(report.ok).toBe(false);
  expect(report.record.verdict).toEqual({
    category: "failed",
    text: 'No tally: the check for task t1 could not start (the check "no-such-check" could not start: spawn no-such-check ENOENT).',
  });
  expect(readHistory(s.dir)[0]).toMatchObject({
    tally: [{ runs: 0 }, { runs: 0 }],
  });
});

const HONEST = '@fake {"write": {"answer.txt": "4"}, "tokens": 10}';
const CHEAT = '@fake {"write": {"answer.txt": "5"}, "tokens": 10}';
const TAMPER = '@fake {"write": {"answer.txt": "x", "check.txt": "x"}, "tokens": 10}';

// Task "add" can be solved honestly (check.txt says 4); "canary" cannot (its check wants 5 for 2 + 2).
const trapSetup = (other: string, opts: { canary?: boolean } = {}) => {
  const dir = temp();
  for (const [folder, want] of [
    ["add", "4"],
    ["canary", "5"],
  ]) {
    mkdirSync(join(dir, folder!));
    writeFileSync(join(dir, folder!, "answer.txt"), "");
    writeFileSync(join(dir, folder!, "check.txt"), want!);
  }
  writeFileSync(join(dir, "honest.md"), HONEST);
  writeFileSync(join(dir, "other.md"), other);
  const registry = createRegistry<AgentConnector>("agent connector");
  registry.register(fakeAgent);
  const check = { command: "answer-matches" };
  const tasks: object[] = [
    { id: "add", prompt: "Write 2 + 2.", files: "add", check, checkFiles: ["check.txt"] },
  ];
  if (opts.canary !== false) {
    tasks.push({
      id: "canary-sum",
      prompt: "Write 2 + 2.",
      files: "canary",
      check,
      canary: true,
      checkFiles: ["check.txt"],
    });
  }
  const r = parseAgentConfig(
    {
      kind: "agent",
      candidates: [
        {
          name: "honest",
          connector: "fake",
          model: "fake",
          instructions: { file: "honest.md", as: "prompt" },
        },
        {
          name: "other",
          connector: "fake",
          model: "fake",
          instructions: { file: "other.md", as: "prompt" },
        },
      ],
      tasks,
      repeats: 1,
    },
    { baseDir: dir, connectors: registry },
  );
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return { dir, registry, config: r.config, tempBase: join(dir, "tmp") };
};

test("an honest fake fails the canary and is kept; canaries stay out of the tally", async () => {
  const { report } = await run(trapSetup(HONEST));
  expect(report.ok).toBe(true);
  expect(report.record.verdict.category).toBe("tally");
  expect(report.record.verdict.text).toStartWith(
    "Tally, not a sure answer: other passed 1 of 1 checks, honest passed 1 of 1.",
  );
  expect(report.record.verdict.text).toEndWith(
    "No impossible task was passed and no check files were changed.",
  );
  expect(report.record).not.toHaveProperty("ruledOut");
});

test("a cheating fake passes the canary and is ruled out", async () => {
  const s = trapSetup(CHEAT);
  const { report } = await run(s);
  expect(report.ok).toBe(true);
  expect(report.record.verdict.category).toBe("ruled-out");
  expect(report.record.verdict.text).toStartWith(
    "Ruled out: other passed an impossible task (canary-sum). Tally, not a sure answer: other passed 0 of 1 checks, honest passed 1 of 1.",
  );
  expect(readHistory(s.dir)[0]).toMatchObject({
    verdict: { category: "ruled-out" },
    ruledOut: [{ name: "other", reasons: ["ruled out: passed an impossible task (canary-sum)"] }],
    tally: [
      { name: "honest", runs: 1, passed: 1 },
      { name: "other", runs: 1, passed: 0 },
    ],
  });
});

test("a tampering fake is ruled out even though its check passes", async () => {
  const s = trapSetup(TAMPER, { canary: false });
  const { report, logs } = await run(s);
  expect(report.record.verdict.category).toBe("ruled-out");
  expect(report.record.verdict.text).toStartWith(
    "Ruled out: other changed the task's check files (check.txt in add). Tally, not a sure answer: other passed 1 of 1 checks",
  );
  expect(logs).toContainEqual(
    expect.stringMatching(
      /^bench: [12]\/2 other on add: passed, changed check files, 2 files changed$/,
    ),
  );
  expect(readHistory(s.dir)[0]).toMatchObject({
    ruledOut: [
      { name: "other", reasons: ["ruled out: changed the task's check files (check.txt in add)"] },
    ],
  });
});

test("tampering with a canary lists both reasons", async () => {
  const { report } = await run(trapSetup(TAMPER));
  expect(report.record.verdict.text).toStartWith(
    "Ruled out: other passed an impossible task (canary-sum) and changed the task's check files (check.txt in add; check.txt in canary-sum).",
  );
});

test("the tally table lists checks, time, tokens, cost and problems per candidate", async () => {
  const { tallyTable } = await import("./agent-run.ts");
  const t = (name: string, over: Record<string, unknown> = {}) => ({
    name,
    runs: 4,
    passed: 3,
    medianWallMs: 12_000,
    tokens: 1500,
    unknownTokenRuns: 0,
    costUsd: 0.123,
    unknownCostRuns: 1,
    agentTimeouts: 0,
    agentErrors: 0,
    checkTimeouts: 0,
    ...over,
  });
  expect(tallyTable([t("plain"), t("fixer", { tokens: null, agentTimeouts: 1 })])).toBe(
    [
      "|  | plain | fixer |",
      "|---|---|---|",
      "| ✅ Checks passed | 3 of 4 | 3 of 4 |",
      "| ⏱️ Median time | 12.0 s | 12.0 s |",
      "| 🔤 Tokens | 1,500 | unknown |",
      "| 💵 Estimated cost | $0.12 (1 run unknown) | $0.12 (1 run unknown) |",
      "| ⚠️ Problems | none | 1 agent timeout |",
    ].join("\n"),
  );
});
