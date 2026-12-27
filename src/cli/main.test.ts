import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunSlotOptions, SlotResult } from "../run/command.ts";
import type { LoadSource } from "../run/load.ts";
import { runsDir } from "../run/retention.ts";
import { configHash, parseConfig } from "./config.ts";
import { main, USAGE, type MainDeps } from "./main.ts";
import { pilotSize } from "./plan.ts";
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
  const call = n++;
  const wobble = (call * 7) % 5;
  const cmd = opts.cmd.join(" ");
  // "flaky" fails every third call; "mid" takes 85 ms-ish.
  const failed = cmd.includes("boom") || (cmd.includes("flaky") && call % 3 === 0);
  return {
    wallMs: (cmd.includes("slow") ? 100 : cmd.includes("mid") ? 85 : 70) + wobble,
    exitCode: failed ? 1 : 0,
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
    learnDir: join(root, ".learn"),
    codeKey: () => "code-1",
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
  expect(out[0]).toStartWith("**B is ");
  expect(out[0]).toContain(
    "## ⚡ Time\n\n| Item | B | vs A |\n|---|---|---|\n| All items (tested) |",
  );
  expect(out[0]).toMatch(/\n\nStopped after \d+ of 100 runs\.$/);
  // No failed runs and the default onFailure: no "Runs that worked" table.
  expect(out[0]).not.toContain("Runs that worked");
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
      verdict: { category: "win" },
      runs: { max: 100, redone: 0, dropped: 0, unknown: 0, tooSmall: 0 },
    },
  });
  const data = lines[0].data;
  // The history keeps plain sentences; criteria cards read them.
  expect(data.verdict.text).toMatch(
    /^B is [\d.–]+% faster than A \(sure\)\. Stopped after \d+ of 100 runs\.$/,
  );
  expect(out[0]).toStartWith(`**${data.verdict.text.split(" Stopped")[0]}**`);
  expect(data.comparisons).toBeUndefined();
  expect(data.tally).toBeUndefined();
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
    "  - color: unknown field, expected one of candidates, items, metric, direction, minEffect, maxRuns, alpha, timeoutFactor, seed, aaRepeats, sampleIntervalMs, onFailure, busyCheck, setup, teardown, rivals",
    "  - candidates: expected a list of 2 to 8 candidates, yours last, got []",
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
    `bench: missing command\n${USAGE}`,
    `bench: unknown command "walk"\n${USAGE}`,
    `bench: missing <config.json>\n${USAGE}`,
    `bench: unexpected argument "b.json"\n${USAGE}`,
    `bench: --seed: expected a whole number, got "1.5"\n${USAGE}`,
    expect.stringContaining("--fast"),
  ]);
  const out: string[] = [];
  expect(await main(["--help"], { ...deps, out: (t) => out.push(t) })).toBe(0);
  expect(out).toEqual([USAGE]);
  expect(USAGE).toContain("bench plan <config.json> [--runs N] [--seed N]");
});

test("bench plan measures 30 runs per candidate by default and prints advice", async () => {
  const { root, out, deps } = setup(goodConfig);
  const slots: string[] = [];
  const code = await main(["plan", "bench.json", "--seed", "4"], {
    ...deps,
    slotRunner: (opts) => {
      slots.push(String(opts.slot));
      return fakeSlot(opts);
    },
  });
  expect(code).toBe(0);
  // 2 items x 15 repeats + 1 warm-up repeat, per candidate.
  expect(slots.filter((s) => !s.startsWith("aa-"))).toHaveLength(2 * 2 * 16);
  expect(out[0]).toContain("Pilot: 30 runs of A and 30 runs of B.");
  expect(out[0]).toMatch(/"maxRuns": \d+/);
  expect(existsSync(join(root, HISTORY_FILE))).toBe(false);
});

test("bench plan exits 1 when a candidate fails and 2 on bad --runs", async () => {
  const bad = {
    ...goodConfig,
    candidates: [goodConfig.candidates[0], { name: "B", command: "bun", args: ["boom"] }],
  };
  const failing = setup(bad);
  expect(await main(["plan", "bench.json"], failing.deps)).toBe(1);
  expect(failing.out[0]).toMatch(/^Can't plan: B exited with code 1\./);

  const { deps, err } = setup(goodConfig);
  expect(await main(["plan", "bench.json", "--runs", "1"], deps)).toBe(2);
  expect(await main(["plan", "bench.json", "--runs", "ten"], deps)).toBe(2);
  expect(await main(["run", "bench.json", "--runs", "20"], deps)).toBe(2);
  expect(await main(["plan"], deps)).toBe(2);
  expect(err.filter((l) => l.startsWith("bench: "))).toEqual([
    `bench: --runs: expected a whole number of at least 2, got "1"\n${USAGE}`,
    `bench: --runs: expected a whole number of at least 2, got "ten"\n${USAGE}`,
    `bench: --runs only works with plan\n${USAGE}`,
    `bench: missing <config.json>\n${USAGE}`,
  ]);
});

test("bench plan rounds the pilot up to whole rounds over the items and says so", async () => {
  const { err, deps } = setup({ ...goodConfig, items: ["a", "b", "c", "d"] });
  const slots: string[] = [];
  const code = await main(["plan", "bench.json", "--seed", "4"], {
    ...deps,
    slotRunner: (opts) => {
      slots.push(String(opts.slot));
      return fakeSlot(opts);
    },
  });
  expect(code).toBe(0);
  // 30 runs over 4 items -> 8 rounds = 32 measured runs, plus 1 warm-up round, per candidate.
  expect(slots.filter((s) => !s.startsWith("aa-"))).toHaveLength(2 * 4 * 9);
  expect(err[0]).toBe("bench: pilot of 32 runs each of A and B, seed 4");
  expect(pilotSize(30, 4)).toBe(32);
  expect(pilotSize(2, 5)).toBe(10);
});

function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, name);
    if (statSync(path).isFile()) files[name] = readFileSync(path, "base64");
  }
  return files;
}

test("bench fresh prints the report, exits 0 and leaves the checked project byte-identical", async () => {
  const project = tempRoot();
  const tool = tempRoot();
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ devDependencies: { typescript: "6.0.0" } }),
  );
  writeFileSync(
    join(project, "package-lock.json"),
    JSON.stringify({ packages: { "node_modules/typescript": { version: "6.0.3" } } }),
  );
  writeFileSync(join(project, "bench.json"), JSON.stringify({ ...goodConfig, rivals: [] }));
  const before = snapshot(project);
  const out: string[] = [];
  const urls: string[] = [];
  const fetch = async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify({ "dist-tags": { latest: "7.0.2" } }), { status: 200 });
  };
  const code = await main(["fresh", project], {
    cwd: tool,
    fetch,
    now: () => Date.UTC(2026, 11, 7),
    out: (t) => out.push(t),
    err: () => {},
  });
  expect(code).toBe(0);
  expect(urls).toEqual(["https://registry.npmjs.org/typescript"]);
  expect(out[0]).toContain(
    ": 1 major behind, 0 minor or patch behind, 0 current, 0 could not check.",
  );
  expect(out[0]).toContain("typescript 6.0.3 → 7.0.2 (npm dev dependency, package-lock.json)");
  expect(snapshot(project)).toEqual(before);
  expect(existsSync(join(tool, ".gg", "fresh-cache.json"))).toBe(true);
});

test("bench fresh still exits 0 when offline", async () => {
  const project = tempRoot();
  writeFileSync(join(project, "package.json"), JSON.stringify({ dependencies: { a: "1.0.0" } }));
  const out: string[] = [];
  const offline = async (): Promise<Response> => {
    throw new TypeError("fetch failed");
  };
  const code = await main(["fresh"], {
    cwd: project,
    fetch: offline,
    out: (t) => out.push(t),
    err: () => {},
  });
  expect(code).toBe(0);
  expect(out[0]).toStartWith(
    ".: 0 major behind, 0 minor or patch behind, 0 current, 1 could not check.\nOffline:",
  );
});

test("bench fresh usage errors exit 2", async () => {
  const { deps, err } = setup(goodConfig);
  expect(await main(["fresh", "nowhere"], deps)).toBe(2);
  expect(await main(["fresh", ".", "extra"], deps)).toBe(2);
  expect(await main(["fresh", "--seed", "1"], deps)).toBe(2);
  expect(await main(["fresh", "--runs", "5"], deps)).toBe(2);
  expect(err).toEqual([
    `bench: nowhere: no such file or folder\n${USAGE}`,
    `bench: unexpected argument "extra"\n${USAGE}`,
    `bench: --seed does not work with fresh\n${USAGE}`,
    `bench: --runs does not work with fresh\n${USAGE}`,
  ]);
  expect(USAGE).toContain("bench fresh [path]");
});

test("bench criteria prints the cards and exits 0", async () => {
  const dir = tempRoot();
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["criteria"], {
    cwd: dir,
    out: (t) => out.push(t),
    err: (t) => err.push(t),
  });
  expect(code).toBe(0);
  expect(err).toEqual([]);
  expect(out[0]).toStartWith(
    "No criteria.json or .gg/bench/criteria.json here; showing the baseline only.\n\nMUST\n",
  );
});

test("bench criteria usage and profile errors exit 2", async () => {
  const dir = tempRoot();
  writeFileSync(join(dir, "bad.json"), JSON.stringify({ criteria: [{ id: "x" }], colour: 1 }));
  const err: string[] = [];
  const deps: MainDeps = { cwd: dir, out: () => {}, err: (t) => err.push(t) };
  expect(await main(["criteria", "nowhere.json"], deps)).toBe(2);
  expect(await main(["criteria", "bad.json", "extra"], deps)).toBe(2);
  expect(await main(["criteria", "--seed", "1"], deps)).toBe(2);
  expect(await main(["criteria", "--runs", "5"], deps)).toBe(2);
  expect(await main(["criteria", "bad.json"], deps)).toBe(2);
  expect(err.slice(0, 4)).toEqual([
    `bench: nowhere.json: no such file\n${USAGE}`,
    `bench: unexpected argument "extra"\n${USAGE}`,
    `bench: --seed does not work with criteria\n${USAGE}`,
    `bench: --runs does not work with criteria\n${USAGE}`,
  ]);
  expect(err[4]).toBe("bench: bad.json has 4 problems:");
  expect(err[5]).toBe("  - colour: unknown field, expected one of agentNative, baseline, criteria");
  expect(USAGE).toContain("bench criteria [profile.json]");
});

test("bench detect writes the draft, then refuses to overwrite it", async () => {
  const dir = tempRoot();
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "x" } }));
  const out: string[] = [];
  const err: string[] = [];
  const deps: MainDeps = { cwd: dir, out: (t) => out.push(t), err: (t) => err.push(t) };
  expect(await main(["detect"], deps)).toBe(0);
  expect(out[0]).toStartWith("Wrote .gg/bench/criteria.draft.json:");
  expect(existsSync(join(dir, ".gg", "bench", "criteria.draft.json"))).toBe(true);
  expect(await main(["detect", "."], deps)).toBe(1);
  expect(err).toEqual([
    "bench: .: .gg/bench/criteria.draft.json already exists; finish or delete it before drafting again.",
  ]);
});

test("bench detect usage errors exit 2", async () => {
  const dir = tempRoot();
  writeFileSync(join(dir, "file.txt"), "x");
  const err: string[] = [];
  const deps: MainDeps = { cwd: dir, out: () => {}, err: (t) => err.push(t) };
  expect(await main(["detect", "nowhere"], deps)).toBe(2);
  expect(await main(["detect", "file.txt"], deps)).toBe(2);
  expect(await main(["detect", ".", "extra"], deps)).toBe(2);
  expect(await main(["detect", "--seed", "1"], deps)).toBe(2);
  expect(await main(["detect", "--runs", "5"], deps)).toBe(2);
  expect(err).toEqual([
    `bench: nowhere: no such folder\n${USAGE}`,
    `bench: file.txt: not a folder\n${USAGE}`,
    `bench: unexpected argument "extra"\n${USAGE}`,
    `bench: --seed does not work with detect\n${USAGE}`,
    `bench: --runs does not work with detect\n${USAGE}`,
  ]);
  expect(readdirSync(dir)).toEqual(["file.txt"]);
  expect(USAGE).toContain("bench detect [path]");
});

// Agent config with the free fake connector; the check "answer-is-ok" is judged by agentSlot below.
function agentProject(): string {
  const root = tempRoot();
  mkdirSync(join(root, "task"));
  writeFileSync(join(root, "task", "answer.txt"), "no");
  writeFileSync(join(root, "fixer.md"), '@fake {"write": {"answer.txt": "ok"}, "tokens": 100}');
  writeFileSync(
    join(root, "agent.json"),
    JSON.stringify({
      kind: "agent",
      candidates: [
        { name: "plain", connector: "fake", model: "fake" },
        {
          name: "fixer",
          connector: "fake",
          model: "fake",
          instructions: { file: "fixer.md", as: "agents-md" },
        },
      ],
      tasks: [
        {
          id: "t1",
          prompt: "Make the check pass.",
          files: "task",
          check: { command: "answer-is-ok" },
        },
      ],
      repeats: 2,
    }),
  );
  return root;
}
async function agentSlot(opts: RunSlotOptions): Promise<SlotResult> {
  const dir = join(runsDir(opts.root!), opts.runId, String(opts.slot));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "stdout.txt"), "");
  writeFileSync(join(dir, "stderr.txt"), "");
  const file = join(opts.cwd ?? ".", "answer.txt");
  return {
    wallMs: 1,
    exitCode: existsSync(file) && readFileSync(file, "utf8") === "ok" ? 0 : 1,
    timedOut: false,
    signal: null,
    peakMemoryBytes: null,
    cpuMs: null,
    cpuScope: null,
    stdoutPath: join(dir, "stdout.txt"),
    stderrPath: join(dir, "stderr.txt"),
  };
}

test("bench run on an agent config prints a tally and records an agent history line", async () => {
  const root = agentProject();
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["run", "agent.json", "--seed", "4"], {
    cwd: root,
    slotRunner: agentSlot,
    commit: () => null,
    agentTempBase: join(root, "tmp"),
    out: (t) => out.push(t),
    err: (t) => err.push(t),
  });
  expect(code).toBe(0);
  expect(err[0]).toBe("bench: tally of fixer (fake) and plain (fake): 4 agent runs, seed 4");
  expect(out.join("\n")).toStartWith(
    "Tally, not a sure answer: fixer passed 2 of 2 checks, plain passed 0 of 2.",
  );
  expect(out.join("\n")).toContain(
    "Tokens and estimated cost (information only): fixer 200 tokens",
  );
  expect(out.join("\n")).toContain("## 🤖 Tally (information only)\n\n|  | plain | fixer |");
  const lines = readFileSync(join(root, HISTORY_FILE), "utf8").trim().split("\n");
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!).data).toMatchObject({
    kind: "agent",
    seed: 4,
    verdict: { category: "tally" },
  });
  // History keeps only the sentences, never the table.
  expect(JSON.parse(lines[0]!).data.verdict.text).not.toContain("|");
});

test("bench plan refuses an agent config; a bad agent config exits 2", async () => {
  const root = agentProject();
  const err: string[] = [];
  expect(await main(["plan", "agent.json"], { cwd: root, err: (t) => err.push(t) })).toBe(2);
  expect(err[0]).toStartWith(
    "bench: agent.json is an agent config; plan only sizes command configs, agent runs are a fixed tally",
  );
  writeFileSync(
    join(root, "bad.json"),
    JSON.stringify({
      kind: "agent",
      candidates: [],
      tasks: [{ id: "t1", prompt: "p", files: "task", check: { command: "x" } }],
    }),
  );
  const bad: string[] = [];
  expect(await main(["run", "bad.json"], { cwd: root, err: (t) => bad.push(t) })).toBe(2);
  expect(bad).toEqual([
    "bench: bad.json has 1 problem:",
    "  - candidates: expected a list of exactly 2 candidates, baseline first, got []",
  ]);
  expect(existsSync(join(root, HISTORY_FILE))).toBe(false);
});

test("bench loop usage and config errors exit 2 without asking anything", async () => {
  const { root, deps, err } = setup(goodConfig);
  let asked = 0;
  deps.confirm = async () => {
    asked++;
    return "y";
  };
  writeFileSync(join(root, "loop.json"), JSON.stringify({ target: ".", colour: "red" }));
  expect(await main(["loop"], deps)).toBe(2);
  expect(await main(["loop", "loop.json", "extra"], deps)).toBe(2);
  expect(await main(["loop", "loop.json", "--seed", "1"], deps)).toBe(2);
  expect(await main(["loop", "loop.json", "--runs", "5"], deps)).toBe(2);
  expect(await main(["loop", "loop.json"], deps)).toBe(2);
  expect(err.slice(0, 4)).toEqual([
    `bench: missing <loop.json>\n${USAGE}`,
    `bench: unexpected argument "extra"\n${USAGE}`,
    `bench: --seed does not work with loop; set seed in the loop config\n${USAGE}`,
    `bench: --runs does not work with loop\n${USAGE}`,
  ]);
  expect(err[4]).toMatch(/^bench: loop\.json has \d+ problems:$/);
  expect(err).toContain(
    "  - colour: unknown field, expected one of target, goal, editable, checkFiles, test, rerunFailedCommand, setup, bench, heldOut, agent, maxAttempts, testTimeoutMinutes, prune, seed",
  );
  expect(asked).toBe(0);
  expect(USAGE).toContain("bench loop <loop.json>");
});

test("three candidates in count mode: tables with runs that worked, comparisons and tally in history", async () => {
  const { root, out, deps } = setup({
    candidates: [
      { name: "A", command: "bun", args: ["-e", "slow"] },
      { name: "M", command: "bun", args: ["-e", "mid"] },
      { name: "B", command: "bun", args: ["-e", "fast flaky"] },
    ],
    items: ["one", "two"],
    maxRuns: 100,
    aaRepeats: 0,
    onFailure: "count",
  });
  n = 0;
  expect(await main(["run", "bench.json", "--seed", "3"], deps)).toBe(0);
  const text = out[0]!;
  expect(text).toContain("| Item | B | vs A | vs M |");
  expect(text).toContain("## ✅ Runs that worked\n\n| Item | A | M | B |");
  expect(text).toMatch(/\| 🏆 Score \| (\d+) of \1 \| (\d+) of \2 \| \d+ of \d+ \|/);
  expect(text).toContain("Fast but wrong? B failed");
  expect(text).toContain("vs A: Stopped after");
  const [line] = history(root);
  expect(line.data.verdict.category).toBe("win");
  expect(line.data.verdict.text).toMatch(/^B is .+ than A \(sure\)\. .*B is .+ than M \(sure\)\./);
  expect(line.data.comparisons.map((c: { rival: string }) => c.rival)).toEqual(["A", "M"]);
  expect(line.data.tally.B.one.failed).toBeGreaterThan(0);
  expect(line.data.tally.A.one.failed).toBe(0);
});

test("a stopped bench run picks up where it stopped; changed code starts fresh", async () => {
  const { root, out, err, deps } = setup(goodConfig);
  const dir = join(root, ".gg", "bench", "resume");
  const stored = () => (existsSync(dir) ? readdirSync(dir) : []);
  // The power goes after the 16 noise-check runs and 14 measured runs.
  const stopAfter = (limit: number) => {
    let calls = 0;
    return (opts: RunSlotOptions) => {
      if (++calls > limit) throw new Error("power cut");
      return fakeSlot(opts);
    };
  };
  const counting = (slots: string[]) => (opts: RunSlotOptions) => {
    slots.push(String(opts.slot));
    return fakeSlot(opts);
  };

  expect(await main(["run", "bench.json"], { ...deps, slotRunner: stopAfter(30) })).toBe(1);
  expect(stored()).toHaveLength(1);
  const seed = err.at(-2)!.match(/seed (\d+)$/)![1];

  // Different code: nothing is reused, the noise check runs again, and the note says why.
  const fresh: string[] = [];
  out.length = 0;
  const changed = { ...deps, runId: "run-2", codeKey: () => "code-2", slotRunner: counting(fresh) };
  expect(await main(["run", "bench.json", "--seed", seed!], changed)).toBe(0);
  expect(fresh.filter((s) => s.startsWith("aa-"))).toHaveLength(16);
  expect(out[0]).toContain("The code changed since a stopped run, so this run started fresh.");
  // A run with its answer leaves nothing to resume.
  expect(stored()).toEqual([]);

  expect(
    await main(["run", "bench.json"], { ...deps, runId: "run-3", slotRunner: stopAfter(30) }),
  ).toBe(1);
  const lines = readFileSync(join(dir, stored()[0]!), "utf8").trim().split("\n");
  // A header, the passed noise check, then one line per kept measured run.
  expect(lines.map((l) => JSON.parse(l).type ?? JSON.parse(l).kind)).toEqual([
    "bench-resume",
    "aa",
    ...Array(14).fill("run"),
  ]);
  const again: string[] = [];
  out.length = 0;
  err.length = 0;
  // No --seed: the stopped run's seed is used, the noise check and the 14 kept runs are not run again.
  expect(
    await main(["run", "bench.json"], { ...deps, runId: "run-4", slotRunner: counting(again) }),
  ).toBe(0);
  expect(err[0]).toMatch(/seed (\d+)$/);
  const runs = history(root);
  expect(runs.at(-1).data.seed).toBe(Number(err[0]!.match(/seed (\d+)$/)![1]));
  expect(again.some((s) => s.startsWith("aa-"))).toBe(false);
  expect(out[0]).toContain(
    "Picked up a stopped run of the same code: 14 stored runs reused and the noise check not run again.",
  );
  expect(stored()).toEqual([]);
});

test("outside git a stopped run can't be resumed, and the notes say so", async () => {
  const { root, out, deps } = setup(goodConfig);
  expect(await main(["run", "bench.json", "--seed", "42"], { ...deps, codeKey: () => null })).toBe(
    0,
  );
  expect(out[0]).toContain("Not in a git repository, so a stopped run will start over next time.");
  expect(existsSync(join(root, ".gg", "bench", "resume"))).toBe(false);
});

test("a stopped bench run starts fresh when only busyCheck changed", async () => {
  const { root, out, deps } = setup(goodConfig);
  const dir = join(root, ".gg", "bench", "resume");
  let calls = 0;
  const stopAfter30 = (opts: RunSlotOptions) => {
    if (++calls > 30) throw new Error("power cut");
    return fakeSlot(opts);
  };
  expect(
    await main(["run", "bench.json", "--seed", "7"], { ...deps, slotRunner: stopAfter30 }),
  ).toBe(1);
  expect(readdirSync(dir)).toHaveLength(1);

  // Same config hash (busyCheck "before-and-during" is left out of it), but a different check.
  const stricter = { ...goodConfig, busyCheck: "before-and-during" };
  expect(configHash(stricter as never)).toBe(configHash(goodConfig as never));
  writeFileSync(join(root, "bench.json"), JSON.stringify(stricter));
  const ran: string[] = [];
  out.length = 0;
  const again = {
    ...deps,
    runId: "run-2",
    slotRunner: (opts: RunSlotOptions) => {
      ran.push(String(opts.slot));
      return fakeSlot(opts);
    },
  };
  expect(await main(["run", "bench.json", "--seed", "7"], again)).toBe(0);
  // Every slot ran again: the 16 noise-check runs and at least the 14 measured ones stored before.
  expect(ran.filter((s) => s.startsWith("aa-"))).toHaveLength(16);
  expect(ran.filter((s) => !s.startsWith("aa-")).length).toBeGreaterThanOrEqual(14);
  expect(out[0]).toContain(
    "The busy check setting changed since a stopped run, so this run started fresh.",
  );
  expect(out[0]).not.toContain("Picked up a stopped run");
});

const BUSY_NOTE =
  'bench: note: busyCheck "before" in the config overrides the automatic choice of when to check for a busy machine; delete it to return to automatic. "before" is still right for commands that launch apps with helper processes outside their own process tree.';
const timeoutNote = (factor: number) =>
  `bench: note: timeoutFactor ${factor} in the config overrides the automatic factor for time limits; delete it to return to automatic.`;

test.each([
  ["neither key", {}, []],
  ["busyCheck", { busyCheck: "before" }, [BUSY_NOTE]],
  ["timeoutFactor", { timeoutFactor: 3 }, [timeoutNote(3)]],
  ["timeoutFactor at its default", { timeoutFactor: 5 }, [timeoutNote(5)]],
  ["both keys", { busyCheck: "before", timeoutFactor: 3 }, [BUSY_NOTE, timeoutNote(3)]],
])("run and plan print one override note per key set in the file: %s", async (_, keys, notes) => {
  for (const command of ["run", "plan"]) {
    const { root, err, deps } = setup({ ...goodConfig, ...keys });
    expect(await main([command, "bench.json", "--seed", "42"], deps)).toBe(0);
    expect(err.filter((l) => l.startsWith("bench: note:"))).toEqual(notes);
    if (command === "run") {
      const { text } = history(root)[0].data.verdict;
      expect(text).toStartWith("B is ");
      expect(text).not.toMatch(/busyCheck|timeoutFactor/);
    }
  }
});
