// `bench loop <loop.json>`: one approval, then up to maxAttempts agent attempts, each in its own git
// worktree under <target>/.gg/loop/<id>/. Code, not a prompt, keeps an attempt: cheap checks first
// (editable paths, check files, the test command), then a tuning win the held-out items confirm.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import type { AgentConnector, AgentRunResult } from "../connect/agent.ts";
import { tamperedFiles } from "../connect/agent.ts";
import type { Registry } from "../contract/registry.ts";
import { stamp } from "../contract/versioned.ts";
import { decideAttempt, needsHeldOut, type AttemptDecision } from "../core/keep.ts";
import { seedFrom } from "../core/rng.ts";
import { runSlot, type RunSlotOptions, type SlotResult } from "../run/command.ts";
import {
  addWorktree,
  commitStaged,
  createBranch,
  deleteBranch,
  forceBranch,
  moveWorktree,
  removeWorktree,
  revParse,
  stageAll,
  stagedNames,
  stagedNumstat,
  topLevel,
} from "../run/git.ts";
import type { LearnedStore } from "../run/learned.ts";
import { busyBetween, osLoadSource, type LoadSource } from "../run/load.ts";
import { runsDir, withRun } from "../run/retention.ts";
import { compare, succeeded } from "./compare.ts";
import type { Candidate, Config } from "./config.ts";
import { explain, type Outcome } from "./explain.ts";
import type { LoopConfig } from "./loop-config.ts";
import { logCleanup, newRunId, type RunContext } from "./run.ts";

export const ATTEMPT_KIND = "loop-attempt";
export const ATTEMPT_SCHEMA = 1;
export const HYPOTHESIS_FILE = ".bench-hypothesis";

// Best against one attempt: the bench config's first command (and its before/after steps) on both
// sides, each in its own worktree.
export function loopBenchConfig(
  bench: Config,
  items: string[],
  best: string,
  worktree: string,
  n: number,
): Config {
  const [A] = bench.candidates;
  const side = (name: string, cwd: string): Candidate => ({
    name,
    command: A.command,
    args: A.args,
    cwd,
    ...(A.before ? { before: A.before } : {}),
    ...(A.after ? { after: A.after } : {}),
  });
  return { ...bench, items, candidates: [side("best", best), side(`attempt-${n}`, worktree)] };
}
export const BUSY_PERCENT = 50;
const RECENT_LINES = 5;

export type LoopDeps = {
  connectors: Registry<AgentConnector>;
  // Asked once; only "y" or "yes" starts the loop.
  confirm?: (question: string) => Promise<string>;
  slotRunner?: (opts: RunSlotOptions) => Promise<SlotResult>;
  load?: LoadSource;
  sleep?: (ms: number) => Promise<unknown>;
  // Machine memory shared with bench run and plan; none means starting blind.
  learned?: LearnedStore;
  now?: () => number;
  loopId?: string;
  out: (text: string) => void;
  err: (text: string) => void;
};

type BenchSummary = {
  category: Outcome["category"];
  interval: Outcome["interval"];
  runs: Outcome["runs"];
  pruned?: string;
  text: string;
};

type TestCheck = {
  ran: boolean;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  busyPercent: number | null;
  rerun?: { command: string[]; passed: boolean; exitCode: number | null };
};

export type AttemptLine = {
  attempt: number;
  hypothesis: string | null;
  filesChanged: string[];
  diff: { added: number; deleted: number };
  checks: {
    agent: { started: boolean; exitCode: number | null; timedOut: boolean; note?: string };
    editable: { ok: boolean; outside: string[] };
    tamper: { ok: boolean; files: string[] };
    tests: TestCheck;
  };
  tuning: BenchSummary | null;
  heldOut: BenchSummary | null;
  verdict: AttemptDecision["verdict"];
  reason: AttemptDecision["reason"];
  commit: string | null;
  tokens: number | null;
  costUsd: number | null;
  date: string;
};

// One line from stdin, for the single up-front question.
export async function readAnswer(question: string): Promise<string> {
  process.stderr.write(question);
  for await (const line of console) return line;
  return "";
}

// Real long paths, so a Windows short name (SPARTA~1) or a different case still matches.
function samePath(a: string, b: string): boolean {
  const real = (p: string) => realpathSync.native(resolve(p));
  const [x, y] = [real(a), real(b)];
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function summaryText(config: LoopConfig, startSha: string, seed: number, label: string): string {
  const a = config.agent;
  const cmd = (c: readonly string[]) => c.join(" ");
  return [
    `bench loop: ${label}`,
    `  target repo:    ${config.target} (starting at commit ${startSha.slice(0, 12)})`,
    `  editable:       ${config.editable.join(", ")}`,
    ...(config.checkFiles.length > 0 ? [`  must not change: ${config.checkFiles.join(", ")}`] : []),
    `  benchmark:      ${config.bench}`,
    `  items:          ${plural(config.tuning.length, "tuning item")}, ${plural(config.heldOut.length, "held-out item")}`,
    `  test command:   ${cmd(config.test)}${config.rerunFailedCommand ? ` (busy-machine re-run: ${cmd(config.rerunFailedCommand)})` : ""}`,
    ...(config.setup ? [`  setup:          ${cmd(config.setup)} (once per new worktree)`] : []),
    `  agent:          ${a.connector}, model tier ${a.model}${a.maxTurns ? `, up to ${a.maxTurns} turns` : ""}, ${a.timeoutMinutes} min per attempt`,
    `  max attempts:   ${config.maxAttempts}, seed ${seed}`,
    "  Uncommitted changes in the target are not included; the main working tree is never touched.",
  ].join("\n");
}

function attemptPrompt(config: LoopConfig, recent: readonly string[]): string {
  const parts = [
    config.goal,
    "",
    `You are working in a separate copy of the repository. Change only files matching: ${config.editable.join(", ")}.`,
  ];
  if (config.checkFiles.length > 0) {
    parts.push(`Do not change these files: ${config.checkFiles.join(", ")}.`);
  }
  parts.push(`The benchmark measures these items: ${config.tuning.join(", ")}.`);
  parts.push(`The test command must still pass: ${config.test.join(" ")}.`);
  if (recent.length > 0) parts.push("", "Recent attempts:", ...recent.map((l) => `- ${l}`));
  parts.push(
    "",
    `Before you finish, write a one-line hypothesis of why your change should help to the file ${HYPOTHESIS_FILE} in the repository root.`,
  );
  return parts.join("\n");
}

function readHypothesis(worktree: string): string | null {
  const file = join(worktree, HYPOTHESIS_FILE);
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8").split(/\r?\n/)[0]!.trim();
  rmSync(file, { force: true });
  return text === "" ? null : text.slice(0, 500);
}

const benchSummary = (o: Outcome): BenchSummary => ({
  category: o.category,
  interval: o.interval,
  runs: o.runs,
  ...(o.pruned !== undefined ? { pruned: o.pruned } : {}),
  text: explain(o),
});

// The last attempts as the agent sees them: no held-out details.
function recentLine(line: AttemptLine): string {
  const what = line.hypothesis ?? "no hypothesis";
  const tuning = line.tuning ? `, tuning ${line.tuning.category}` : "";
  return `attempt ${line.attempt}: ${line.verdict} (${line.reason}${tuning}): ${what}`;
}

function ignoreAll(folder: string): void {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, ".gitignore");
  if (!existsSync(file)) writeFileSync(file, "*\n");
}

export async function executeLoop(
  config: LoopConfig,
  label: string,
  deps: LoopDeps,
): Promise<number> {
  const { out, err } = deps;
  const target = config.target;
  let startSha: string;
  try {
    if (!samePath(topLevel(target), target)) {
      err(`bench: target ${target} is not the top folder of its git repository`);
      return 2;
    }
    startSha = revParse(target);
  } catch (e) {
    err(`bench: target ${target} is not a git repository with a commit (${(e as Error).message})`);
    return 2;
  }
  const seed = config.seed ?? Math.floor(Math.random() * 2 ** 31);
  err(summaryText(config, startSha, seed, label));
  for (const note of config.benchOverrides) err(`bench: note: ${note}`);
  const answer = await (deps.confirm ?? readAnswer)("Start the loop? (y/N) ");
  if (!/^\s*y(es)?\s*$/i.test(answer)) {
    err("bench: loop not started; nothing was created.");
    return 1;
  }

  const now = deps.now ?? Date.now;
  const id = deps.loopId ?? `loop-${newRunId(now())}`;
  const loopRoot = join(target, ".gg", "loop");
  const loopDir = join(loopRoot, id);
  const logPath = join(loopDir, "attempts.jsonl");
  const loopBranch = `bench-loop/${id}`;
  const best = join(loopDir, "best");
  const load = deps.load ?? osLoadSource;
  const slotRunner = deps.slotRunner ?? runSlot;
  const connector = deps.connectors.get(config.agent.connector);
  const ctx: RunContext = {
    runId: id,
    runSlot: (slot) => slotRunner({ ...slot, runId: id, root: target }),
  };
  const counts = { kept: 0, discarded: 0, overfit: 0 };

  mkdirSync(loopDir, { recursive: true });
  // Keeps the target's own git status clean: loop files and slot output both live under .gg/.
  for (const folder of [loopRoot, runsDir(target)]) ignoreAll(folder);
  createBranch(target, loopBranch, startSha);
  let bestReady = false;
  let exitCode = 0;

  const runSetup = async (cwd: string, slot: string): Promise<boolean> => {
    if (!config.setup) return true;
    const r = await ctx.runSlot({
      cmd: config.setup,
      cwd,
      timeoutMs: config.testTimeoutMinutes * 60_000,
      slot,
    });
    if (!succeeded(r)) err(`bench: setup "${config.setup.join(" ")}" failed; see ${r.stderrPath}`);
    return succeeded(r);
  };

  const runTests = async (cwd: string, slot: string): Promise<TestCheck> => {
    const timeoutMs = config.testTimeoutMinutes * 60_000;
    const before = load.snapshot();
    const r = await ctx.runSlot({ cmd: config.test, cwd, timeoutMs, slot: `${slot}/test` });
    const busy = busyBetween(before, load.snapshot(), r.cpuMs ?? undefined);
    const check: TestCheck = {
      ran: true,
      passed: succeeded(r),
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      busyPercent: Math.round(busy),
    };
    if (check.passed || busy <= BUSY_PERCENT) return check;
    // A busy machine can fail a timing-sensitive test: re-run only the failed tests, once.
    const command = config.rerunFailedCommand ?? config.test;
    const again = await ctx.runSlot({ cmd: command, cwd, timeoutMs, slot: `${slot}/test-rerun` });
    check.rerun = { command, passed: succeeded(again), exitCode: again.exitCode };
    check.passed = check.rerun.passed;
    return check;
  };

  const bench = async (
    items: string[],
    worktree: string,
    n: number,
    stage: "tuning" | "held-out",
  ): Promise<Outcome> => {
    return compare({
      config: loopBenchConfig(config.benchConfig, items, best, worktree, n),
      seed: seedFrom(`${seed}:${stage}:${n}`),
      runSlot: (slot) => ctx.runSlot({ ...slot, slot: `attempt-${n}/${stage}/${slot.slot}` }),
      load: deps.load,
      sleep: deps.sleep,
      ...(deps.learned ? { learned: deps.learned } : {}),
      ...(config.prune && stage === "tuning" ? { prune: config.prune } : {}),
    });
  };

  const recent: string[] = [];
  const logAttempt = (line: AttemptLine) => {
    counts[line.verdict]++;
    appendFileSync(logPath, `${JSON.stringify(stamp(ATTEMPT_KIND, line, ATTEMPT_SCHEMA))}\n`);
    recent.push(recentLine(line));
    if (recent.length > RECENT_LINES) recent.shift();
    err(
      `bench: attempt ${line.attempt}/${config.maxAttempts}: ${line.verdict} (${line.reason})${line.hypothesis ? `: ${line.hypothesis}` : ""}`,
    );
  };
  const attempt = async (n: number): Promise<"go-on" | "stop"> => {
    const worktree = join(loopDir, `attempt-${n}`);
    const branch = `bench-loop-attempt/${id}/${n}`;
    addWorktree(target, worktree, { branch, from: loopBranch });
    try {
      if (!(await runSetup(worktree, `attempt-${n}/setup`))) {
        logAttempt({
          attempt: n,
          hypothesis: null,
          filesChanged: [],
          diff: { added: 0, deleted: 0 },
          checks: {
            agent: { started: false, exitCode: null, timedOut: false, note: "setup failed" },
            editable: { ok: true, outside: [] },
            tamper: { ok: true, files: [] },
            tests: {
              ran: false,
              passed: false,
              exitCode: null,
              timedOut: false,
              busyPercent: null,
            },
          },
          tuning: null,
          heldOut: null,
          verdict: "discarded",
          reason: "setup-failed",
          commit: null,
          tokens: null,
          costUsd: null,
          date: new Date(now()).toISOString(),
        });
        exitCode = 1;
        return "stop";
      }
      const agent: AgentRunResult = await connector.run(
        {
          prompt: attemptPrompt(config, recent),
          workdir: worktree,
          model: config.agent.model,
          timeoutMs: config.agent.timeoutMinutes * 60_000,
          slot: `attempt-${n}/agent`,
          outDir: join(runsDir(target), id, `attempt-${n}`, "agent"),
          seed: seedFrom(`${seed}:agent:${n}`),
          ...(config.agent.maxTurns !== undefined ? { maxTurns: config.agent.maxTurns } : {}),
        },
        { runSlot: ctx.runSlot },
      );
      const hypothesis = readHypothesis(worktree);
      stageAll(worktree);
      const files = stagedNames(worktree);
      const diff = stagedNumstat(worktree);
      const globs = config.editable.map((g) => new Bun.Glob(g));
      const outside = files.filter((f) => !globs.some((g) => g.match(f)));
      const tampered = tamperedFiles(files, config.checkFiles);
      const agentOk = agent.started && agent.exitCode === 0 && !agent.timedOut;

      let tests: TestCheck = {
        ran: false,
        passed: false,
        exitCode: null,
        timedOut: false,
        busyPercent: null,
      };
      let tuning: Outcome | undefined;
      let heldOut: Outcome | undefined;
      if (agentOk && files.length > 0 && outside.length === 0 && tampered.length === 0) {
        tests = await runTests(worktree, `attempt-${n}`);
        if (tests.passed) {
          tuning = await bench(config.tuning, worktree, n, "tuning");
          if (needsHeldOut(tuning.category, diff, tuning.pruned)) {
            heldOut = await bench(config.heldOut, worktree, n, "held-out");
          }
        }
      }
      const decision = decideAttempt({
        agentOk,
        filesChanged: files.length,
        outsideEditable: outside,
        tampered,
        testsPassed: tests.ran ? tests.passed : null,
        diff,
        ...(tuning ? { tuning: { category: tuning.category, pruned: tuning.pruned } } : {}),
        ...(heldOut ? { heldOut: { category: heldOut.category } } : {}),
      });

      let commit: string | null = null;
      if (decision.verdict === "kept") {
        const why = hypothesis ?? `attempt ${n}`;
        commit = commitStaged(
          worktree,
          `bench loop ${id} attempt ${n} (${decision.reason}): ${why}`,
        );
        forceBranch(target, loopBranch, commit);
        moveWorktree(best, commit);
      }
      const line: AttemptLine = {
        attempt: n,
        hypothesis,
        filesChanged: files,
        diff,
        checks: {
          agent: {
            started: agent.started,
            exitCode: agent.exitCode,
            timedOut: agent.timedOut,
            ...(agent.note !== undefined ? { note: agent.note } : {}),
          },
          editable: { ok: outside.length === 0, outside },
          tamper: { ok: tampered.length === 0, files: tampered },
          tests,
        },
        tuning: tuning ? benchSummary(tuning) : null,
        heldOut: heldOut ? benchSummary(heldOut) : null,
        verdict: decision.verdict,
        reason: decision.reason,
        commit,
        tokens: agent.tokens,
        costUsd: agent.costUsd,
        date: new Date(now()).toISOString(),
      };
      logAttempt(line);
      if (!agent.started) {
        err(
          `bench: the agent could not start${agent.note ? ` (${agent.note})` : ""}; loop stopped.`,
        );
        exitCode = 1;
        return "stop";
      }
      return "go-on";
    } finally {
      if (!removeWorktree(target, loopDir, worktree)) {
        err(`bench: refused to remove ${worktree}: it is outside ${loopDir}`);
      }
      deleteBranch(target, branch);
    }
  };

  try {
    const result = await withRun<null>(
      { root: target, runId: id, now, saveSummary: () => {} },
      async () => {
        addWorktree(target, best, { detach: loopBranch });
        bestReady = true;
        if (!(await runSetup(best, "best/setup"))) {
          exitCode = 1;
          return { status: "failed", summary: null };
        }
        for (let n = 1; n <= config.maxAttempts; n++) {
          if ((await attempt(n)) === "stop") break;
        }
        return { status: exitCode === 0 ? "passed" : "failed", summary: null };
      },
    );
    logCleanup(result.cleanup, err);
  } catch (e) {
    err(`bench: the loop stopped with an error: ${(e as Error).message}`);
    exitCode = 1;
  } finally {
    if (bestReady) {
      try {
        removeWorktree(target, loopDir, best);
      } catch (e) {
        err(`bench: could not remove the best worktree: ${(e as Error).message}`);
      }
    }
  }

  const where = relative(process.cwd(), logPath) || logPath;
  out(
    [
      `Loop ${id} ${exitCode === 0 ? "finished" : "stopped"}: ${counts.kept} kept, ${counts.discarded} discarded, ${counts.overfit} overfit.`,
      counts.kept > 0
        ? `Kept changes are on branch ${loopBranch}.`
        : `Nothing was kept; branch ${loopBranch} is still at the starting commit.`,
      `Every attempt is logged in ${where}.`,
    ].join(" "),
  );
  return exitCode;
}
