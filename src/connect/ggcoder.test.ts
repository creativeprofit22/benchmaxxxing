import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunSlotOptions, SlotResult } from "../run/command.ts";
import type { AgentRunInput } from "./agent.ts";
import { findGgcoder, ggcoderArgs, ggcoderConnector, parseTranscript } from "./ggcoder.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "ggcoder", "run.ndjson");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "bench-ggcoder-"));
  dirs.push(d);
  return d;
};
const input = (over: Partial<AgentRunInput> = {}): AgentRunInput => {
  const d = temp();
  return {
    prompt: "-fix the bug",
    workdir: join(d, "work"),
    model: "sonnet",
    timeoutMs: 60_000,
    slot: "2/agent",
    outDir: join(d, "agent"),
    seed: 1,
    ...over,
  };
};
// Stands in for runSlot: no process starts; stdout gets the given transcript.
const fakeSlot = (stdout: string | null, over: Partial<SlotResult> = {}) => {
  const calls: Omit<RunSlotOptions, "runId" | "root">[] = [];
  const runSlot = async (opts: Omit<RunSlotOptions, "runId" | "root">): Promise<SlotResult> => {
    calls.push(opts);
    const d = temp();
    const stdoutPath = join(d, "stdout.txt");
    const stderrPath = join(d, "stderr.txt");
    if (stdout !== null) copyFileSync(stdout, stdoutPath);
    else writeFileSync(stdoutPath, "");
    writeFileSync(stderrPath, over.exitCode === null ? "spawn ENOENT\n" : "");
    return {
      wallMs: 1,
      exitCode: 0,
      timedOut: false,
      signal: null,
      peakMemoryBytes: null,
      cpuMs: null,
      cpuScope: null,
      stdoutPath,
      stderrPath,
      ...over,
    };
  };
  return { calls, runSlot };
};
const installed = {
  platform: "win32",
  env: { LOCALAPPDATA: "C:\\L" },
  exists: (p: string) => p.startsWith(join("C:\\L", "GG Coder")),
};

test("finds the desktop app's own Node and sidecar, newest install first", () => {
  const fork = join("C:\\L", "GG Coder Local Fork");
  const plain = join("C:\\L", "GG Coder");
  expect(findGgcoder(installed)).toEqual({
    cmd: [join(fork, "ggnode.exe"), join(fork, "sidecar", "app-sidecar.mjs")],
  });
  expect(
    findGgcoder({ ...installed, exists: (p) => !p.includes("Local Fork") && p.startsWith("C:") }),
  ).toEqual({ cmd: [join(plain, "ggnode.exe"), join(plain, "sidecar", "app-sidecar.mjs")] });
  expect(findGgcoder({ ...installed, exists: () => false })).toBeNull();
  expect(findGgcoder({ platform: "linux", which: () => "/usr/bin/ggcoder" })).toEqual({
    cmd: ["/usr/bin/ggcoder"],
  });
  expect(findGgcoder({ platform: "linux", which: () => null })).toBeNull();
});

test("the Local Fork install gets its own login folder unless one is already set", () => {
  const identity = join("C:\\H", ".gg", "identities", "com.ggcoder.local-fork");
  const withLogin = { ...installed, home: "C:\\H", exists: (p: string) => p.startsWith("C:") };
  expect(findGgcoder(withLogin)?.env).toEqual({ GG_AGENT_DIR: identity });
  expect(
    findGgcoder({ ...withLogin, env: { ...installed.env, GG_AGENT_DIR: "D:\\mine" } })?.env,
  ).toBeUndefined();
  expect(findGgcoder({ ...installed, home: "C:\\H" })?.env).toBeUndefined();
});

test("arguments: json mode, model id, optional max turns, prompt after --", () => {
  expect(ggcoderArgs("claude-opus-5-5", "-x", 12)).toEqual([
    "--json",
    "--model",
    "claude-opus-5-5",
    "--max-turns",
    "12",
    "--",
    "-x",
  ]);
});

test("tokens add up every kind; cost is estimated from list prices", () => {
  const text = readFileSync(FIXTURE, "utf8");
  const sonnet = parseTranscript(text, "claude-sonnet-5-5")!;
  expect(sonnet.tokens).toBe(106_700);
  // 2200×2 + 500×10 + 100000×0.2 + 4000×2.5, per million.
  expect(sonnet.costUsd).toBeCloseTo(0.0394, 10);
  expect(parseTranscript(text, "unknown-model")).toEqual({ tokens: 106_700, costUsd: null });
});

test("missing or broken usage is unknown, never 0", () => {
  expect(parseTranscript("", "claude-sonnet-5-5")).toBeNull();
  expect(
    parseTranscript(
      'not json\n{"type":"agent_done"}\n{"type":"agent_done","totalUsage":{"inputTokens":"x"}}',
      "claude-sonnet-5-5",
    ),
  ).toBeNull();
});

test("runs GG Coder in the work folder through runSlot and reads its transcript", async () => {
  const { calls, runSlot } = fakeSlot(FIXTURE);
  const inp = input({ maxTurns: 5 });
  const r = await ggcoderConnector(installed).run(inp, { runSlot });
  expect(calls).toEqual([
    {
      cmd: [
        join("C:\\L", "GG Coder Local Fork", "ggnode.exe"),
        join("C:\\L", "GG Coder Local Fork", "sidecar", "app-sidecar.mjs"),
        "--json",
        "--model",
        "claude-sonnet-5-5",
        "--max-turns",
        "5",
        "--",
        "-fix the bug",
      ],
      cwd: inp.workdir,
      timeoutMs: 60_000,
      slot: "2/agent",
    },
  ]);
  expect(r.started).toBe(true);
  expect(r.tokens).toBe(106_700);
  expect(r.transcriptPath).toEndWith("stdout.txt");
});

test("a run with no usage keeps exit code and timeout, and tokens unknown", async () => {
  const { runSlot } = fakeSlot(null, { exitCode: null, timedOut: true });
  const r = await ggcoderConnector(installed).run(input({ model: "opus" }), { runSlot });
  expect(r).toMatchObject({ started: true, timedOut: true, tokens: null, costUsd: null });
});

test("a process that never started, or no install, is reported as not started", async () => {
  const { runSlot } = fakeSlot(null, { exitCode: null });
  const r = await ggcoderConnector(installed).run(input(), { runSlot });
  expect(r.started).toBe(false);
  expect(r.note).toBe("GG Coder could not start: spawn ENOENT");

  const none = fakeSlot(null);
  const inp = input();
  mkdirSync(inp.outDir, { recursive: true });
  const missing = await ggcoderConnector({ ...installed, exists: () => false }).run(inp, none);
  expect(missing.started).toBe(false);
  expect(missing.note).toStartWith("GG Coder was not found");
  expect(none.calls).toEqual([]);
});

test("the fake tier is refused", async () => {
  const { runSlot } = fakeSlot(null);
  await expect(
    ggcoderConnector(installed).run(input({ model: "fake" }), { runSlot }),
  ).rejects.toThrow('the ggcoder connector runs "sonnet" or "opus", not "fake"');
});
