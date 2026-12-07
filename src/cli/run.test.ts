import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunSlotOptions, SlotResult } from "../run/command.ts";
import { runsDir } from "../run/retention.ts";
import {
  HISTORY_FILE,
  executeRun,
  type RunContext,
  type CommandRunRecord,
  type RunReport,
} from "./run.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "bmx-cli-run-"));
  temps.push(dir);
  return dir;
}

// Writes output where the real runSlot would, without starting a process.
const seen: RunSlotOptions[] = [];
async function fakeSlot(opts: RunSlotOptions): Promise<SlotResult> {
  seen.push(opts);
  const dir = join(runsDir(opts.root ?? process.cwd()), opts.runId, String(opts.slot));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "stdout.txt"), "out");
  writeFileSync(join(dir, "stderr.txt"), "");
  return {
    wallMs: 1,
    exitCode: 0,
    timedOut: false,
    signal: null,
    peakMemoryBytes: null,
    cpuMs: null,
    cpuScope: null,
    stdoutPath: join(dir, "stdout.txt"),
    stderrPath: join(dir, "stderr.txt"),
  };
}

const record = (
  category: CommandRunRecord["verdict"]["category"],
  text: string,
): CommandRunRecord => ({
  configHash: "f".repeat(64),
  seed: 7,
  candidates: [
    { name: "A", command: "a", args: [] },
    { name: "B", command: "b", args: ["{item}"] },
  ],
  metric: "wallMs",
  verdict: { category, text },
  interval: category === "win" ? { lower: 0.1, upper: 0.2 } : null,
  runs: {
    used: category === "win" ? 4 : 0,
    max: 10,
    redone: 1,
    dropped: 0,
    unknown: 0,
    tooSmall: 0,
  },
});

const drive = (report: RunReport) => async (ctx: RunContext) => {
  await ctx.runSlot({ cmd: ["x"], timeoutMs: 1000, slot: 0 });
  return report;
};

test("a passing run saves a history line and its folder is cleaned up", async () => {
  const root = tempRoot();
  const logs: string[] = [];
  const out = await executeRun(
    {
      root,
      runId: "pass-1",
      now: () => 0,
      slotRunner: fakeSlot,
      log: (m) => logs.push(m),
      commit: () => "abc123",
    },
    drive({ ok: true, record: record("win", "B is faster") }),
  );
  expect(seen.at(-1)?.root).toBe(root);
  expect(out.cleanup.deleted).toEqual(["pass-1"]);
  expect(existsSync(join(runsDir(root), "pass-1"))).toBe(false);
  const lines = readFileSync(join(root, HISTORY_FILE), "utf8").trim().split("\n");
  expect(lines.map((l) => JSON.parse(l))).toEqual([
    {
      kind: "history-line",
      schema: 1,
      data: {
        id: "pass-1",
        date: "1970-01-01T00:00:00.000Z",
        commit: "abc123",
        ...record("win", "B is faster"),
      },
    },
  ]);
  expect(logs).toEqual([]);
});

test("a failing run keeps its folder with a failed marker and still saves a history line", async () => {
  const root = tempRoot();
  const out = await executeRun(
    {
      root,
      runId: "fail-1",
      now: () => 0,
      slotRunner: fakeSlot,
      log: () => {},
      commit: () => null,
    },
    drive({ ok: false, record: record("too-noisy", "No answer") }),
  );
  expect(out.ok).toBe(false);
  expect(out.cleanup.deleted).toEqual([]);
  const dir = join(runsDir(root), "fail-1");
  expect(existsSync(join(dir, "0", "stdout.txt"))).toBe(true);
  expect(JSON.parse(readFileSync(join(dir, "run.json"), "utf8")).data.status).toBe("failed");
  const line = JSON.parse(readFileSync(join(root, HISTORY_FILE), "utf8"));
  expect(line.data).toEqual({
    id: "fail-1",
    date: "1970-01-01T00:00:00.000Z",
    commit: null,
    ...record("too-noisy", "No answer"),
  });
});
