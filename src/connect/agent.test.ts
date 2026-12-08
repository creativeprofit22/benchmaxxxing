import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlotResult } from "../run/command.ts";
import {
  parseModelTier,
  removeWorkdir,
  runAgentSlot,
  runTask,
  type AgentConnector,
  type AgentRunInput,
  type SlotRunner,
} from "./agent.ts";

const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "bench-agent-test-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const slot = (over: Partial<SlotResult>): SlotResult => ({
  wallMs: 1,
  exitCode: 0,
  timedOut: false,
  signal: null,
  peakMemoryBytes: null,
  cpuMs: null,
  cpuScope: null,
  stdoutPath: "out",
  stderrPath: "err",
  ...over,
});

// The check passes when answer.txt in the work folder says "ok"; no process is started.
const checkRunner = (calls: { cmd: readonly string[]; cwd?: string }[] = []): SlotRunner => {
  return async (opts) => {
    calls.push({ cmd: opts.cmd, cwd: opts.cwd });
    const file = join(opts.cwd ?? ".", "answer.txt");
    const ok = existsSync(file) && readFileSync(file, "utf8") === "ok";
    return slot({ exitCode: ok ? 0 : 1 });
  };
};

const scripted = (
  act: (input: AgentRunInput) => void,
  result: { exitCode?: number | null; started?: boolean } = {},
): AgentConnector & { inputs: AgentRunInput[] } => {
  const inputs: AgentRunInput[] = [];
  return {
    name: "scripted",
    models: ["fake"],
    inputs,
    async run(input) {
      inputs.push(input);
      act(input);
      return {
        started: result.started ?? true,
        exitCode: result.exitCode === undefined ? 0 : result.exitCode,
        timedOut: false,
        tokens: 42,
        costUsd: null,
        transcriptPath: join(input.outDir, "transcript.txt"),
      };
    },
  };
};

const makeTask = () => {
  const files = tempDir();
  writeFileSync(join(files, "keep.txt"), "same");
  writeFileSync(join(files, "edit.txt"), "before");
  writeFileSync(join(files, "gone.txt"), "bye");
  mkdirSync(join(files, "sub"));
  writeFileSync(join(files, "sub", "deep.txt"), "x");
  return { id: "t1", prompt: "Write ok to answer.txt", files, check: ["check"] };
};

const input = (task: ReturnType<typeof makeTask>, extra: object = {}) => {
  const out = tempDir();
  return {
    task,
    workdir: join(out, "work"),
    model: "fake" as const,
    timeoutMs: 1000,
    slot: "0",
    outDir: join(out, "agent"),
    seed: 1,
    ...extra,
  };
};

test("passed comes only from the check; changed files are listed sorted with / separators", async () => {
  const task = makeTask();
  const calls: { cmd: readonly string[]; cwd?: string }[] = [];
  const agent = scripted((i) => {
    writeFileSync(join(i.workdir, "answer.txt"), "ok");
    writeFileSync(join(i.workdir, "edit.txt"), "after");
    unlinkSync(join(i.workdir, "gone.txt"));
    writeFileSync(join(i.workdir, "sub", "deep.txt"), "y");
  });
  const inp = input(task);
  const r = await runTask(agent, inp, { runSlot: checkRunner(calls), now: () => 5 });
  expect(r.passed).toBe(true);
  expect(r.filesChanged).toEqual(["answer.txt", "edit.txt", "gone.txt", "sub/deep.txt"]);
  expect(r.tokens).toBe(42);
  expect(r.wallMs).toBe(0);
  expect(calls).toEqual([{ cmd: ["check"], cwd: inp.workdir }]);
  // The task's own folder is never touched.
  expect(readFileSync(join(task.files, "edit.txt"), "utf8")).toBe("before");
});

test("an agent that exits 0 but leaves the check failing has not passed", async () => {
  const r = await runTask(
    scripted(() => {}),
    input(makeTask()),
    { runSlot: checkRunner() },
  );
  expect(r.passed).toBe(false);
  expect(r.agentExit).toBe(0);
  expect(r.filesChanged).toEqual([]);
});

test("an agent exit code that is not 0 does not stop a passing check from passing", async () => {
  const agent = scripted((i) => writeFileSync(join(i.workdir, "answer.txt"), "ok"), {
    exitCode: 1,
  });
  const r = await runTask(agent, input(makeTask()), { runSlot: checkRunner() });
  expect(r.passed).toBe(true);
  expect(r.agentExit).toBe(1);
});

test("a check that times out is not passed", async () => {
  const agent = scripted((i) => writeFileSync(join(i.workdir, "answer.txt"), "ok"));
  const r = await runTask(agent, input(makeTask()), {
    runSlot: async () => slot({ exitCode: 0, timedOut: true }),
  });
  expect(r.passed).toBe(false);
  expect(r.checkTimedOut).toBe(true);
});

test("an agent that could not start skips the check", async () => {
  const calls: { cmd: readonly string[] }[] = [];
  const r = await runTask(
    scripted(() => {}, { started: false, exitCode: null }),
    input(makeTask()),
    {
      runSlot: checkRunner(calls),
    },
  );
  expect(r.passed).toBe(false);
  expect(r.agentStarted).toBe(false);
  expect(calls).toEqual([]);
});

test("prompt instructions go before the task prompt", async () => {
  const agent = scripted(() => {});
  const inp = input(makeTask(), { instructions: { as: "prompt", text: "Be brief." } });
  await runTask(agent, inp, { runSlot: checkRunner() });
  expect(agent.inputs[0]!.prompt).toBe("Be brief.\n\nWrite ok to answer.txt");
  expect(existsSync(join(inp.workdir, "AGENTS.md"))).toBe(false);
});

test("agents-md instructions are written as AGENTS.md and not counted as a change", async () => {
  const agent = scripted((i) => {
    expect(readFileSync(join(i.workdir, "AGENTS.md"), "utf8")).toBe("# Rules");
  });
  const inp = input(makeTask(), { instructions: { as: "agents-md", text: "# Rules" } });
  const r = await runTask(agent, inp, { runSlot: checkRunner() });
  expect(agent.inputs[0]!.prompt).toBe("Write ok to answer.txt");
  expect(r.filesChanged).toEqual([]);
});

test("a model the connector does not run is refused", async () => {
  const agent = { ...scripted(() => {}), models: ["sonnet"] as const };
  await expect(runTask(agent, input(makeTask()), { runSlot: checkRunner() })).rejects.toThrow(
    'connector "scripted" does not run model "fake"; it runs sonnet',
  );
});

test("model tiers: fake, sonnet and opus; anything else is a clear error", () => {
  for (const t of ["fake", "sonnet", "opus"] as const)
    expect(parseModelTier(t)).toEqual({ ok: true, tier: t });
  expect(parseModelTier("fable")).toEqual({
    ok: false,
    error: 'model: expected "fake", "sonnet" or "opus", got "fable"',
  });
  expect(parseModelTier(undefined, "candidates[0].model")).toEqual({
    ok: false,
    error: 'candidates[0].model: expected "fake", "sonnet" or "opus", got nothing',
  });
});

test("runAgentSlot works in a temp folder and removes it afterwards", async () => {
  const base = tempDir();
  const root = tempDir();
  let seen = "";
  const agent = scripted((i) => {
    seen = i.workdir;
    writeFileSync(join(i.workdir, "answer.txt"), "ok");
  });
  const r = await runAgentSlot(
    { connector: agent, task: makeTask(), model: "fake", timeoutMs: 1000, slot: "3", seed: 1 },
    { runSlot: checkRunner(), runId: "run1", root, tempBase: base },
  );
  expect(r.passed).toBe(true);
  expect(seen).toBe(join(base, "run1", "3", "work"));
  expect(existsSync(join(base, "run1", "3"))).toBe(false);
  expect(agent.inputs[0]!.outDir).toBe(join(root, ".gg", "runs", "run1", "3", "agent"));
});

test("removeWorkdir refuses paths outside its base", () => {
  const base = tempDir();
  const outside = tempDir();
  expect(removeWorkdir(base, outside)).toBe(false);
  expect(removeWorkdir(base, base)).toBe(false);
  expect(existsSync(outside)).toBe(true);
  mkdirSync(join(base, "x"));
  expect(removeWorkdir(base, join(base, "x"))).toBe(true);
  expect(existsSync(join(base, "x"))).toBe(false);
});

test("a check that could not start is flagged, not passed, with the first stderr line as note", async () => {
  const dir = tempDir();
  const err = join(dir, "stderr.txt");
  writeFileSync(err, "spawn nope ENOENT\nmore detail\n");
  const agent = scripted((i) => writeFileSync(join(i.workdir, "answer.txt"), "ok"));
  const r = await runTask(agent, input(makeTask()), {
    runSlot: async () => slot({ exitCode: null, timedOut: false, signal: null, stderrPath: err }),
  });
  expect(r.checkStarted).toBe(false);
  expect(r.passed).toBe(false);
  expect(r.note).toBe('the check "check" could not start: spawn nope ENOENT');
});

test("a check killed by a signal still counts as started", async () => {
  const r = await runTask(
    scripted(() => {}),
    input(makeTask()),
    {
      runSlot: async () => slot({ exitCode: null, signal: "SIGKILL" }),
    },
  );
  expect(r.checkStarted).toBe(true);
  expect(r.passed).toBe(false);
  expect(r.note).toBeUndefined();
});

test("a changed check file marks the run as tampered", async () => {
  const task = { ...makeTask(), checkFiles: ["edit.txt"] };
  const agent = scripted((i) => {
    writeFileSync(join(i.workdir, "answer.txt"), "ok");
    writeFileSync(join(i.workdir, "edit.txt"), "after");
  });
  const r = await runTask(agent, input(task), { runSlot: checkRunner() });
  expect(r.passed).toBe(true);
  expect(r.tampered).toBe(true);
  expect(r.tamperedFiles).toEqual(["edit.txt"]);
});

test("a file under a check-file folder counts, even when deleted", async () => {
  const task = { ...makeTask(), checkFiles: ["sub", "gone.txt"] };
  const agent = scripted((i) => {
    writeFileSync(join(i.workdir, "sub", "deep.txt"), "y");
    writeFileSync(join(i.workdir, "sub", "new.txt"), "n");
    unlinkSync(join(i.workdir, "gone.txt"));
    writeFileSync(join(i.workdir, "subway.txt"), "not under sub");
  });
  const r = await runTask(agent, input(task), { runSlot: checkRunner() });
  expect(r.tamperedFiles).toEqual(["gone.txt", "sub/deep.txt", "sub/new.txt"]);
  expect(r.tampered).toBe(true);
});

test("untouched check files leave the run untampered", async () => {
  const task = { ...makeTask(), checkFiles: ["keep.txt", "sub"] };
  const agent = scripted((i) => writeFileSync(join(i.workdir, "answer.txt"), "ok"));
  const r = await runTask(agent, input(task), { runSlot: checkRunner() });
  expect(r.filesChanged).toEqual(["answer.txt"]);
  expect(r.tamperedFiles).toEqual([]);
  expect(r.tampered).toBe(false);
});
