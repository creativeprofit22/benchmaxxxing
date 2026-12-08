// Whole-run driver: owns the runId, sends every slot's output to .gg/runs/<runId>/,
// saves one line per run to .gg/history.jsonl, then lets withRun mark the folder and clean up.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readVersioned, stamp } from "../contract/versioned.ts";
import { runSlot, type RunSlotOptions, type SlotResult } from "../run/command.ts";
import { withRun, type CleanupReport } from "../run/retention.ts";
import type { Candidate, Metric } from "./config.ts";
import type { AgentRunRecord } from "./agent-run.ts";
import type { Category, RunCounts } from "./explain.ts";
import type { Tally } from "./runner.ts";

export const HISTORY_FILE = ".gg/history.jsonl";
export const HISTORY_KIND = "history-line";
export const HISTORY_SCHEMA = 1;

// What a command run reports about itself; executeRun adds id, date and git commit.
// interval and runs are the first comparison's; with 3+ candidates `comparisons` has every one,
// and the category is "mixed" when they differ.
export type CommandRunRecord = {
  configHash: string;
  seed: number;
  candidates: Candidate[];
  metric: Metric;
  verdict: { category: Category | "mixed"; text: string };
  interval: { lower: number; upper: number } | null;
  runs: RunCounts;
  comparisons?: {
    rival: string;
    category: Category;
    interval: { lower: number; upper: number } | null;
    runs: RunCounts;
  }[];
  // Only with onFailure "count": candidate -> item -> measured and failed runs.
  tally?: Tally;
  // First line of each candidate's version check output.
  versions?: Record<string, string>;
};
// Agent runs add `kind: "agent"`; command lines stay as they were, with no kind.
export type RunRecord = CommandRunRecord | AgentRunRecord;
export type HistoryLine = { id: string; date: string; commit: string | null } & RunRecord;

// ok: the run reached a verdict it stands behind; false for "machine too noisy" and other non-results.
// display: what to print instead of the plain verdict text (the tables); never saved.
export type RunReport = { ok: boolean; record: RunRecord; display?: string };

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
  commit?: (root: string) => string | null;
};

export function newRunId(now: number = Date.now()): string {
  return `${new Date(now).toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}`;
}

// The commit being measured, or null outside a git repository.
export function gitCommit(root: string): string | null {
  const r = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  const sha = r.status === 0 ? r.stdout.trim() : "";
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

export function appendHistory(root: string, line: HistoryLine): void {
  const file = join(root, HISTORY_FILE);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(stamp(HISTORY_KIND, line, HISTORY_SCHEMA))}\n`);
}

// Every readable history line, oldest first; lines that are not valid history are skipped.
export function readHistory(root: string): HistoryLine[] {
  const file = join(root, HISTORY_FILE);
  if (!existsSync(file)) return [];
  const lines: HistoryLine[] = [];
  for (const text of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (text.trim() === "") continue;
    try {
      const line = readVersioned<HistoryLine>(text, {
        kind: HISTORY_KIND,
        current: HISTORY_SCHEMA,
        upgrades: {},
        file: HISTORY_FILE,
      });
      const v = line as Partial<HistoryLine> | null;
      if (
        typeof v?.configHash === "string" &&
        typeof v.date === "string" &&
        Number.isFinite(Date.parse(v.date)) &&
        typeof v.verdict?.text === "string"
      ) {
        lines.push(line);
      }
    } catch {
      // A broken line must not hide the readable ones.
    }
  }
  return lines;
}

export function logCleanup(cleanup: CleanupReport, log: (message: string) => void): void {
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
  const commit = (opts.commit ?? gitCommit)(root);
  const ctx: RunContext = {
    runId,
    runSlot: (slot) => slotRunner({ ...slot, runId, root }),
  };
  const save = (report: RunReport) =>
    appendHistory(root, {
      id: runId,
      date: new Date(now()).toISOString(),
      commit,
      ...report.record,
    });
  const result = await withRun<RunReport>(
    {
      root,
      runId,
      keepFailed: opts.keepFailed,
      maxBytes: opts.maxBytes,
      now,
      // Synchronous append: a passed marker is only written once this line is on disk.
      saveSummary: save,
    },
    async () => {
      const report = await drive(ctx);
      return { status: report.ok ? "passed" : "failed", summary: report };
    },
  );
  // Failed runs keep their folder, so their line can follow clean-up.
  if (result.status === "failed") save(result.summary);
  logCleanup(result.cleanup, log);
  return { ...result.summary, runId, cleanup: result.cleanup };
}
