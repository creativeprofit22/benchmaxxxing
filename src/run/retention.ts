// Cleans up .gg/runs/ after each run: passing runs go once their summary is saved,
// the newest failures stay, and the oldest go first when over the size cap.
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { readVersioned, stamp } from "../contract/versioned.ts";

export const DEFAULT_KEEP_FAILED = 5;
export const DEFAULT_MAX_BYTES = 2 * 1024 ** 3;
export const MARKER_FILE = "run.json";
export const MARKER_KIND = "run-marker";
export const MARKER_SCHEMA = 1;

export type RunStatus = "passed" | "failed" | "unknown";
export type RunMarker = { status: "passed" | "failed"; finishedAt: number };
export type RunInfo = { id: string; status: RunStatus; bytes: number; finishedAt: number };
export type CleanupOptions = { keepFailed?: number; maxBytes?: number; protect?: string };
export type CleanupPlan = {
  delete: { id: string; reason: string }[];
  keep: RunInfo[];
  totalBytesAfter: number;
};
export type CleanupResult = { deleted: string[]; refused: { id: string; reason: string }[] };

export function runsDir(root: string): string {
  return join(root, ".gg", "runs");
}

export function planCleanup(runs: readonly RunInfo[], opts: CleanupOptions = {}): CleanupPlan {
  const keepFailed = opts.keepFailed ?? DEFAULT_KEEP_FAILED;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isInteger(keepFailed) || keepFailed < 0) {
    throw new RangeError(`keepFailed must be a whole number from 0, got ${keepFailed}`);
  }
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError(`maxBytes must be a number from 0, got ${maxBytes}`);
  }
  const del: CleanupPlan["delete"] = [];
  const failed: RunInfo[] = [];
  for (const run of runs) {
    if (run.status === "passed") del.push({ id: run.id, reason: "passed; summary saved" });
    else failed.push(run);
  }
  // Newest first; ties broken by id so the result never depends on input order.
  failed.sort((a, b) => b.finishedAt - a.finishedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const keep: RunInfo[] = [];
  failed.forEach((run, i) => {
    if (i < keepFailed || run.id === opts.protect) keep.push(run);
    else del.push({ id: run.id, reason: `older than the last ${keepFailed} failures` });
  });
  let total = keep.reduce((sum, r) => sum + r.bytes, 0);
  for (let i = keep.length - 1; i >= 0 && total > maxBytes; i--) {
    const run = keep[i];
    if (run === undefined || run.id === opts.protect) continue;
    keep.splice(i, 1);
    total -= run.bytes;
    del.push({ id: run.id, reason: "over size cap" });
  }
  return { delete: del, keep, totalBytesAfter: total };
}

function folderBytes(path: string): number {
  const st = lstatSync(path);
  if (!st.isDirectory()) return st.size;
  let sum = 0;
  for (const name of readdirSync(path)) sum += folderBytes(join(path, name));
  return sum;
}

export function readMarker(dir: string): RunMarker | undefined {
  const file = join(dir, MARKER_FILE);
  try {
    const m = readVersioned<RunMarker>(readFileSync(file, "utf8"), {
      kind: MARKER_KIND,
      current: MARKER_SCHEMA,
      upgrades: {},
      file,
    });
    if ((m.status === "passed" || m.status === "failed") && Number.isFinite(m.finishedAt)) return m;
  } catch {
    // Missing or unreadable: the caller treats the run as unknown.
  }
  return undefined;
}

export function writeMarker(dir: string, marker: RunMarker): void {
  mkdirSync(dir, { recursive: true });
  const body = stamp(MARKER_KIND, marker, MARKER_SCHEMA);
  writeFileSync(join(dir, MARKER_FILE), `${JSON.stringify(body)}\n`);
}

export function scanRuns(root: string): RunInfo[] {
  const base = runsDir(root);
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const runs: RunInfo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(base, entry.name);
    const marker = readMarker(dir);
    runs.push({
      id: entry.name,
      status: marker?.status ?? "unknown",
      bytes: folderBytes(dir),
      finishedAt: marker?.finishedAt ?? lstatSync(dir).mtimeMs,
    });
  }
  return runs;
}

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function applyCleanup(
  plan: Pick<CleanupPlan, "delete">,
  root: string = process.cwd(),
): CleanupResult {
  const result: CleanupResult = { deleted: [], refused: [] };
  const base = runsDir(root);
  let realBase: string;
  try {
    realBase = realpathSync(base);
  } catch {
    return result;
  }
  for (const { id } of plan.delete) {
    const target = resolve(base, id);
    if (!inside(resolve(base), target)) {
      result.refused.push({ id, reason: "path is outside .gg/runs" });
      continue;
    }
    let real: string;
    try {
      real = realpathSync(target);
    } catch {
      continue;
    }
    if (!inside(realBase, real)) {
      result.refused.push({ id, reason: "path resolves outside .gg/runs" });
      continue;
    }
    rmSync(target, { recursive: true, force: true });
    result.deleted.push(id);
  }
  return result;
}

export type RunOutcome<S> = { status: "passed" | "failed"; summary: S };
export type WithRunOptions<S> = {
  root?: string;
  runId: string;
  keepFailed?: number;
  maxBytes?: number;
  // Saves the run's summary (CLI-1: history.jsonl) before a passing folder may be deleted.
  saveSummary: (summary: S) => unknown;
  now?: () => number;
};
export type CleanupReport = CleanupResult & { plan?: CleanupPlan; error?: Error };

export async function withRun<S>(
  opts: WithRunOptions<S>,
  body: () => Promise<RunOutcome<S>>,
): Promise<RunOutcome<S> & { cleanup: CleanupReport }> {
  const root = opts.root ?? process.cwd();
  const base = resolve(runsDir(root));
  const dir = resolve(base, opts.runId);
  if (!inside(base, dir) || /[\\/]/.test(opts.runId)) {
    throw new RangeError(`runId must be a single folder name, got ${JSON.stringify(opts.runId)}`);
  }
  const now = opts.now ?? Date.now;
  let outcome: RunOutcome<S> | undefined;
  let failure: { error: unknown } | undefined;
  let cleanup: CleanupReport = { deleted: [], refused: [] };
  try {
    outcome = await body();
    if (outcome.status === "passed") await opts.saveSummary(outcome.summary);
  } catch (error) {
    failure = { error };
  } finally {
    const status = !failure && outcome?.status === "passed" ? "passed" : "failed";
    try {
      writeMarker(dir, { status, finishedAt: now() });
      const plan = planCleanup(scanRuns(root), {
        keepFailed: opts.keepFailed,
        maxBytes: opts.maxBytes,
        protect: status === "failed" ? opts.runId : undefined,
      });
      cleanup = { ...applyCleanup(plan, root), plan };
    } catch (error) {
      cleanup = { ...cleanup, error: error instanceof Error ? error : new Error(String(error)) };
    }
  }
  if (failure) throw failure.error;
  if (!outcome) throw new Error("run finished without an outcome");
  return { ...outcome, cleanup };
}
