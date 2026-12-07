// Whole-run driver: owns the runId, sends every slot's output to .gg/runs/<runId>/,
// saves the summary to .gg/history.jsonl, then lets withRun mark the folder and clean up.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { stamp } from "../contract/versioned.ts";
import { runSlot, type RunSlotOptions, type SlotResult } from "../run/command.ts";
import { withRun, type CleanupReport } from "../run/retention.ts";

export const HISTORY_FILE = ".gg/history.jsonl";
export const HISTORY_KIND = "history-line";
export const HISTORY_SCHEMA = 1;

// ok: the run reached a verdict it stands behind; false for "machine too noisy" and other non-results.
export type RunReport = { ok: boolean; verdict: string; statistics: unknown };
export type HistoryLine = { id: string; date: string; verdict: string; statistics: unknown };

export type RunContext = {
  runId: string;
  runSlot: (opts: Omit<RunSlotOptions, "runId" | "root">) => Promise<SlotResult>;
};

export type ExecuteRunOptions = {
  root?: string;
  runId?: string;
  keepFailed?: number;
  maxBytes?: number;
  now?: () => number;
  log?: (message: string) => void;
  slotRunner?: (opts: RunSlotOptions) => Promise<SlotResult>;
};

export function newRunId(now: number = Date.now()): string {
  return `${new Date(now).toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}`;
}

export function appendHistory(root: string, line: HistoryLine): void {
  const file = join(root, HISTORY_FILE);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(stamp(HISTORY_KIND, line, HISTORY_SCHEMA))}\n`);
}

function logCleanup(cleanup: CleanupReport, log: (message: string) => void): void {
  for (const { id, reason } of cleanup.refused) log(`clean-up refused to delete ${id}: ${reason}`);
  if (cleanup.error) log(`clean-up failed: ${cleanup.error.message}`);
}

export async function executeRun(
  opts: ExecuteRunOptions,
  drive: (ctx: RunContext) => Promise<RunReport>,
): Promise<RunReport & { runId: string; cleanup: CleanupReport }> {
  const root = opts.root ?? process.cwd();
  const now = opts.now ?? Date.now;
  const runId = opts.runId ?? newRunId(now());
  const log = opts.log ?? ((message) => console.error(message));
  const slotRunner = opts.slotRunner ?? runSlot;
  const ctx: RunContext = {
    runId,
    runSlot: (slot) => slotRunner({ ...slot, runId, root }),
  };
  const result = await withRun<RunReport>(
    {
      root,
      runId,
      keepFailed: opts.keepFailed,
      maxBytes: opts.maxBytes,
      now,
      // Synchronous append: a passed marker is only written once this line is on disk.
      saveSummary: (report) =>
        appendHistory(root, {
          id: runId,
          date: new Date(now()).toISOString(),
          verdict: report.verdict,
          statistics: report.statistics,
        }),
    },
    async () => {
      const report = await drive(ctx);
      return { status: report.ok ? "passed" : "failed", summary: report };
    },
  );
  logCleanup(result.cleanup, log);
  return { ...result.summary, runId, cleanup: result.cleanup };
}
