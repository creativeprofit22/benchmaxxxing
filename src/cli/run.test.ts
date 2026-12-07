import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunSlotOptions, SlotResult } from "../run/command.ts";
import { runsDir } from "../run/retention.ts";
import { HISTORY_FILE, executeRun, type RunContext, type RunReport } from "./run.ts";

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
    stdoutPath: join(dir, "stdout.txt"),
    stderrPath: join(dir, "stderr.txt"),
  };
}

const drive = (report: RunReport) => async (ctx: RunContext) => {
  await ctx.runSlot({ cmd: ["x"], timeoutMs: 1000, slot: 0 });
  return report;
};

test("a passing run saves a history line and its folder is cleaned up", async () => {
  const root = tempRoot();
  const logs: string[] = [];
  const out = await executeRun(
    { root, runId: "pass-1", now: () => 0, slotRunner: fakeSlot, log: (m) => logs.push(m) },
    drive({ ok: true, verdict: "B is faster", statistics: { runs: 4 } }),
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
        verdict: "B is faster",
        statistics: { runs: 4 },
      },
    },
  ]);
  expect(logs).toEqual([]);
});

test("a failing run keeps its folder with a failed marker", async () => {
  const root = tempRoot();
  const out = await executeRun(
    { root, runId: "fail-1", now: () => 0, slotRunner: fakeSlot, log: () => {} },
    drive({ ok: false, verdict: "machine too noisy", statistics: {} }),
  );
  expect(out.ok).toBe(false);
  expect(out.cleanup.deleted).toEqual([]);
  const dir = join(runsDir(root), "fail-1");
  expect(existsSync(join(dir, "0", "stdout.txt"))).toBe(true);
  expect(JSON.parse(readFileSync(join(dir, "run.json"), "utf8")).data.status).toBe("failed");
  expect(existsSync(join(root, HISTORY_FILE))).toBe(false);
});
