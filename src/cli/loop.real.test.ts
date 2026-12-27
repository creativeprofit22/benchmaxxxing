// Touches git: a temp repo, the scripted fake agent, a fake slot runner that reads speed.json in the
// slot's own folder, and a fake load that can turn busy during the test command.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { AgentConnector, AgentRunInput } from "../connect/agent.ts";
import { createFakeAgent, type FakeAction } from "../connect/fake-agent.ts";
import { createRegistry } from "../contract/registry.ts";
import { makeRng } from "../core/rng.ts";
import type { RunSlotOptions, SlotResult } from "../run/command.ts";
import { commitStaged, git, revParse, stageAll, status } from "../run/git.ts";
import type { LoadSource } from "../run/load.ts";
import { runsDir } from "../run/retention.ts";
import { main } from "./main.ts";

const temps: string[] = [];
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

const speed = (a: number, h = a) => JSON.stringify({ a, b: a, c: a, h });

function project(loop: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bench-loop-"));
  temps.push(dir);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "speed.json"), speed(100));
  writeFileSync(join(repo, "check.txt"), "do not touch\n");
  stageAll(repo);
  const start = commitStaged(repo, "start");
  writeFileSync(
    join(dir, "bench.json"),
    JSON.stringify({
      candidates: [
        { name: "base", command: "fake-bench", args: ["{item}"] },
        { name: "other", command: "fake-bench", args: ["{item}"] },
      ],
      items: ["a", "b", "c", "h"],
      minEffect: 0.05,
      maxRuns: 60,
      aaRepeats: 0,
    }),
  );
  writeFileSync(
    join(dir, "loop.json"),
    JSON.stringify({
      target: "repo",
      goal: "Make the benchmark faster.",
      editable: ["speed.json"],
      checkFiles: ["check.txt"],
      test: { command: "fake-test" },
      setup: { command: "fake-setup" },
      bench: "bench.json",
      heldOut: ["h"],
      agent: { connector: "fake", model: "fake" },
      maxAttempts: 3,
      seed: 3,
      ...loop,
    }),
  );
  return { dir, repo, start };
}

function harness(script: Record<number, FakeAction>, testExits: number[] = []) {
  const prompts: string[] = [];
  const calls: string[] = [];
  const registry = createRegistry<AgentConnector>("agent connector");
  registry.register(
    createFakeAgent((input: AgentRunInput) => {
      prompts.push(input.prompt);
      const n = Number(/attempt-(\d+)$/.exec(basename(input.workdir))![1]);
      return script[n] ?? {};
    }),
  );
  let busy = false;
  let ticks = { busyMs: 0, totalMs: 0 };
  const load: LoadSource = {
    snapshot: () => {
      ticks = { busyMs: ticks.busyMs + (busy ? 950 : 0), totalMs: ticks.totalMs + 1000 };
      return ticks;
    },
  };
  const rng = makeRng(42);
  const slotRunner = async (opts: RunSlotOptions): Promise<SlotResult> => {
    const dir = join(runsDir(opts.root!), opts.runId, String(opts.slot));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "stdout.txt"), "");
    writeFileSync(join(dir, "stderr.txt"), "");
    const cmd = opts.cmd[0]!;
    calls.push(cmd);
    let wallMs = 10;
    let exitCode = 0;
    if (cmd === "fake-bench") {
      const times = JSON.parse(readFileSync(join(opts.cwd!, "speed.json"), "utf8"));
      wallMs = times[opts.env!.BENCH_ITEM!] * (1 + (rng() - 0.5) * 0.01);
    } else if (cmd === "fake-test") {
      exitCode = testExits.shift() ?? 0;
      // A failing test run looks like it happened on a busy machine.
      busy = exitCode !== 0;
    } else if (cmd === "fake-setup-attempts" && basename(opts.cwd!).startsWith("attempt-")) {
      exitCode = 1;
    } else {
      busy = false;
    }
    return {
      wallMs,
      exitCode,
      timedOut: false,
      signal: null,
      peakMemoryBytes: null,
      cpuMs: null,
      cpuScope: null,
      stdoutPath: join(dir, "stdout.txt"),
      stderrPath: join(dir, "stderr.txt"),
    };
  };
  return { prompts, calls, registry, load, slotRunner };
}

async function runLoop(
  dir: string,
  h: ReturnType<typeof harness>,
  answer = "y",
): Promise<{ code: number; asked: number; out: string[]; err: string[]; errAtQuestion: string[] }> {
  let asked = 0;
  let errAtQuestion: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["loop", "loop.json"], {
    cwd: dir,
    learnDir: join(dir, ".learn"),
    runId: "loop-test",
    agentConnectors: h.registry,
    slotRunner: h.slotRunner,
    load: h.load,
    sleep: async () => {},
    confirm: async () => {
      asked++;
      errAtQuestion = [...err];
      return answer;
    },
    out: (t) => out.push(t),
    err: (t) => err.push(t),
  });
  return { code, asked, out, err, errAtQuestion };
}

type Line = { kind: string; data: Record<string, any> };
const attempts = (repo: string): Line[] =>
  readFileSync(join(repo, ".gg", "loop", "loop-test", "attempts.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

const hyp = (text: string) => ({ ".bench-hypothesis": `${text}\n` });

test("a win is kept on the loop branch; a loss and an overfit are discarded; the main tree is untouched", async () => {
  const { dir, repo, start } = project();
  const h = harness({
    1: { write: { "speed.json": speed(80), ...hyp("cache the answer") } },
    2: { write: { "speed.json": speed(120), ...hyp("try a slower path") } },
    // Faster on the tuning items, slower on the held-out one.
    3: { write: { "speed.json": speed(60, 120), ...hyp("special-case a, b and c") } },
  });
  const r = await runLoop(dir, h);
  expect(r.err.join("\n")).not.toContain("error");
  expect(r.code).toBe(0);
  expect(r.asked).toBe(1);
  expect(r.out).toHaveLength(1);
  expect(r.out[0]).toStartWith(
    "Loop loop-test finished: 1 kept, 1 discarded, 1 overfit. Kept changes are on branch bench-loop/loop-test. Every attempt is logged in ",
  );
  expect(r.out[0]).toEndWith("attempts.jsonl.");

  // Exactly one new commit on the loop branch, holding attempt 1's change.
  expect(git(repo, ["rev-list", "--count", `${start}..bench-loop/loop-test`]).trim()).toBe("1");
  expect(git(repo, ["show", "bench-loop/loop-test:speed.json"])).toBe(speed(80));
  expect(git(repo, ["log", "-1", "--format=%s", "bench-loop/loop-test"]).trim()).toBe(
    "bench loop loop-test attempt 1 (win): cache the answer",
  );
  // Attempt branches and worktrees are gone; the main tree is where it was.
  expect(git(repo, ["branch", "--list", "bench-loop-attempt/*"]).trim()).toBe("");
  expect(git(repo, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(1);
  expect(existsSync(join(repo, ".gg", "loop", "loop-test", "best"))).toBe(false);
  expect(revParse(repo)).toBe(start);
  expect(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("main");
  expect(status(repo)).toBe("");
  expect(readFileSync(join(repo, "speed.json"), "utf8")).toBe(speed(100));

  const lines = attempts(repo);
  expect(lines.map((l) => l.kind)).toEqual(["loop-attempt", "loop-attempt", "loop-attempt"]);
  expect(
    lines.map((l) => [l.data.attempt, l.data.verdict, l.data.reason, l.data.hypothesis]),
  ).toEqual([
    [1, "kept", "win", "cache the answer"],
    [2, "discarded", "loss", "try a slower path"],
    [3, "overfit", "overfit", "special-case a, b and c"],
  ]);
  const [one, two, three] = lines.map((l) => l.data);
  expect(one!.commit).toBe(revParse(repo, "bench-loop/loop-test"));
  expect(one!.filesChanged).toEqual(["speed.json"]);
  expect(one!.checks.tests).toMatchObject({ ran: true, passed: true });
  expect(one!.tuning.category).toBe("win");
  expect(one!.heldOut.category).toBe("win");
  expect(two!.heldOut).toBeNull();
  expect(two!.commit).toBeNull();
  expect(three!.tuning.category).toBe("win");
  expect(three!.heldOut.category).toBe("loss");
  expect(typeof one!.tokens).toBe("number");

  // The agent sees the tuning items and the last attempts, never the held-out item.
  expect(h.prompts).toHaveLength(3);
  expect(h.prompts[0]).toContain("The benchmark measures these items: a, b, c.");
  expect(h.prompts[2]).toContain("attempt 1: kept (win, tuning win): cache the answer");
  expect(h.prompts[2]).toContain("attempt 2: discarded (loss, tuning loss): try a slower path");
  for (const p of h.prompts) expect(p).not.toMatch(/\bh\b/);
  // Setup ran once for best and once per attempt.
  expect(h.calls.filter((c) => c === "fake-setup")).toHaveLength(4);
});

test("a test that fails on a busy machine re-runs only the rerun command, once", async () => {
  const { dir, repo } = project({
    maxAttempts: 1,
    rerunFailedCommand: { command: "fake-rerun" },
  });
  const h = harness({ 1: { write: { "speed.json": speed(80) } } }, [1]);
  const r = await runLoop(dir, h);
  expect(r.code).toBe(0);
  expect(h.calls.filter((c) => c === "fake-test")).toHaveLength(1);
  expect(h.calls.filter((c) => c === "fake-rerun")).toHaveLength(1);
  const tests = attempts(repo)[0]!.data.checks.tests;
  expect(tests).toMatchObject({ ran: true, passed: true, exitCode: 1 });
  expect(tests.busyPercent).toBeGreaterThan(50);
  expect(tests.rerun).toEqual({ command: ["fake-rerun"], passed: true, exitCode: 0 });
  expect(attempts(repo)[0]!.data.verdict).toBe("kept");
});

test("without a rerun command a busy-machine failure repeats only the test command once", async () => {
  const { dir, repo } = project({ maxAttempts: 1 });
  const h = harness({ 1: { write: { "speed.json": speed(80) } } }, [1, 1]);
  const r = await runLoop(dir, h);
  expect(r.code).toBe(0);
  expect(h.calls.filter((c) => c === "fake-test")).toHaveLength(2);
  const line = attempts(repo)[0]!.data;
  expect(line.checks.tests.rerun).toEqual({ command: ["fake-test"], passed: false, exitCode: 1 });
  expect([line.verdict, line.reason]).toEqual(["discarded", "tests-failed"]);
  expect(line.tuning).toBeNull();
});

test("changes outside the editable paths or to check files fail before the tests run", async () => {
  // check.txt sits inside the editable paths, so only the tamper check can stop it.
  const { dir, repo } = project({ maxAttempts: 2, editable: ["speed.json", "*.txt"] });
  const h = harness({
    1: { write: { "src/other.ts": "x" } },
    2: { write: { "speed.json": speed(80), "check.txt": "changed" } },
  });
  expect((await runLoop(dir, h)).code).toBe(0);
  expect(attempts(repo).map((l) => l.data.reason)).toEqual(["outside-editable", "tampered"]);
  expect(h.calls.filter((c) => c === "fake-test")).toHaveLength(0);
});

test("answering anything but yes creates nothing and exits 1", async () => {
  const { dir, repo, start } = project();
  const h = harness({});
  const r = await runLoop(dir, h, "n");
  expect(r.code).toBe(1);
  expect(r.asked).toBe(1);
  expect(r.err[0]).toContain("target repo:");
  expect(r.err.at(-1)).toBe("bench: loop not started; nothing was created.");
  expect(existsSync(join(repo, ".gg"))).toBe(false);
  expect(git(repo, ["branch", "--list", "bench-loop*"]).trim()).toBe("");
  expect(revParse(repo)).toBe(start);
  expect(h.prompts).toHaveLength(0);
});

test("the bench config's override notes are printed once, after the summary and before the question", async () => {
  const { dir } = project();
  const file = join(dir, "bench.json");
  const bench = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...bench, busyCheck: "before", timeoutFactor: 5 }));
  const r = await runLoop(dir, harness({}), "n");
  expect(r.code).toBe(1);
  expect(r.asked).toBe(1);
  expect(r.errAtQuestion).toHaveLength(3);
  expect(r.errAtQuestion[0]).toContain("target repo:");
  expect(r.errAtQuestion[1]).toStartWith('bench: note: busyCheck "before" in the config');
  expect(r.errAtQuestion[2]).toStartWith("bench: note: timeoutFactor 5 in the config");
  expect(r.err.filter((l) => l.startsWith("bench: note:"))).toHaveLength(2);
});

test("an agent that cannot start stops the loop with exit 1 and cleans up", async () => {
  const { dir, repo, start } = project();
  const h = harness({ 1: { cannotStart: true } });
  const r = await runLoop(dir, h);
  expect(r.code).toBe(1);
  expect(h.prompts).toHaveLength(1);
  expect(attempts(repo).map((l) => l.data.reason)).toEqual(["agent-error"]);
  expect(r.out[0]).toStartWith("Loop loop-test stopped: 0 kept, 1 discarded, 0 overfit.");
  expect(git(repo, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(1);
  expect(revParse(repo, "bench-loop/loop-test")).toBe(start);
  // The kept failed run's output must not show up in the target's git status.
  expect(existsSync(runsDir(repo))).toBe(true);
  expect(status(repo)).toBe("");
});

test("a setup that fails in an attempt worktree is logged as setup-failed and stops the loop", async () => {
  const { dir, repo, start } = project({ setup: { command: "fake-setup-attempts" } });
  const h = harness({});
  const r = await runLoop(dir, h);
  expect(r.code).toBe(1);
  expect(h.prompts).toHaveLength(0);
  const lines = attempts(repo);
  expect(lines).toHaveLength(1);
  expect(lines[0]!.data).toMatchObject({
    attempt: 1,
    verdict: "discarded",
    reason: "setup-failed",
    hypothesis: null,
    commit: null,
    checks: { agent: { started: false, note: "setup failed" }, tests: { ran: false } },
  });
  expect(r.out[0]).toStartWith("Loop loop-test stopped: 0 kept, 1 discarded, 0 overfit.");
  expect(git(repo, ["branch", "--list", "bench-loop-attempt/*"]).trim()).toBe("");
  expect(git(repo, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(1);
  expect(revParse(repo, "bench-loop/loop-test")).toBe(start);
});
