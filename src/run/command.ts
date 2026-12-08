// Runs one schedule slot as a process: times it, records exit code and output files,
// and kills the whole process tree on timeout.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseReported } from "../core/reported.ts";
import { median } from "../core/stats.ts";
import { runsDir } from "./retention.ts";
import { DEFAULT_INTERVAL_MS, samplePeakMemory, type CpuScope, type Sampler } from "./sampler.ts";

export const DEFAULT_TIMEOUT_FACTOR = 5;
export const DEFAULT_FIRST_RUN_CEILING_MS = 600_000;

// Never a fixed number: median pilot time × factor, or the ceiling before any pilot exists.
export function slotTimeoutMs({
  pilotMs,
  factor = DEFAULT_TIMEOUT_FACTOR,
  firstRunCeilingMs = DEFAULT_FIRST_RUN_CEILING_MS,
}: {
  pilotMs: readonly number[];
  factor?: number;
  firstRunCeilingMs?: number;
}): number {
  if (!Number.isFinite(factor) || factor <= 0) {
    throw new RangeError(`timeout factor must be a positive number, got ${factor}`);
  }
  if (!Number.isFinite(firstRunCeilingMs) || firstRunCeilingMs <= 0) {
    throw new RangeError(`firstRunCeilingMs must be a positive number, got ${firstRunCeilingMs}`);
  }
  const m = median(pilotMs);
  return m === undefined ? firstRunCeilingMs : m * factor;
}

export type SlotResult = {
  wallMs: number;
  exitCode: number | null;
  timedOut: boolean;
  // Set when the child died from a signal we didn't send (crash, OOM kill); null otherwise.
  signal: string | null;
  // Sampled peak memory (whole tree on Windows); null when no reading was taken, never 0.
  peakMemoryBytes: number | null;
  // User + system CPU time; cpuScope says whether it covers the whole tree or the direct child.
  cpuMs: number | null;
  cpuScope: CpuScope | null;
  stdoutPath: string;
  stderrPath: string;
  // `BENCH name=value` lines from stdout; only read when RunSlotOptions.reported is set.
  reported?: Record<string, number>;
};

export const BUILTIN_METRICS = ["wallMs", "cpuMs", "peakMemoryBytes"] as const;
export type BuiltinMetric = (typeof BUILTIN_METRICS)[number];
// A built-in reading, or any other name the command reports itself on stdout.
export type Metric = string;
export const isBuiltinMetric = (m: string): m is BuiltinMetric =>
  (BUILTIN_METRICS as readonly string[]).includes(m);

export type Readings = Partial<Pick<SlotResult, BuiltinMetric | "reported">>;

// The chosen metric's value; "too-small" when it read 0 (e.g. CPU time under Windows' ~15.6 ms step),
// which no ratio can use, and "missing" when there was no reading at all.
// A reported number must be above 0; anything else counts as no reading.
export function metricReading(r: Readings, metric: Metric): number | "missing" | "too-small" {
  if (!isBuiltinMetric(metric)) {
    const v = r.reported?.[metric];
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : "missing";
  }
  const v = r[metric];
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return "missing";
  return v === 0 ? "too-small" : v;
}

// The chosen metric's value, or null when it is missing or too small to use.
export function metricValue(r: Readings, metric: Metric): number | null {
  const v = metricReading(r, metric);
  return typeof v === "number" ? v : null;
}

export type RunSlotOptions = {
  cmd: readonly string[];
  cwd?: string;
  env?: Record<string, string>;
  shell?: boolean;
  timeoutMs: number;
  runId: string;
  slot: number | string;
  // Project folder; output goes to <root>/.gg/runs/<runId>/<slot>/, where clean-up looks.
  root?: string;
  // How often memory is sampled; defaults to 50 ms.
  sampleIntervalMs?: number;
  // Read `BENCH name=value` lines from stdout into SlotResult.reported.
  reported?: boolean;
};

function readReported(path: string): Record<string, number> {
  try {
    return parseReported(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

function killTree(pid: number): void {
  if (process.platform === "win32") {
    // Exits non-zero when the tree has already gone; nothing to do then.
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group has already exited.
  }
}

export function runSlot(opts: RunSlotOptions): Promise<SlotResult> {
  const [file, ...args] = opts.cmd;
  if (file === undefined) throw new Error("runSlot needs a command");
  if (!(opts.timeoutMs > 0))
    throw new RangeError(`timeoutMs must be positive, got ${opts.timeoutMs}`);
  const dir = join(runsDir(opts.root ?? process.cwd()), opts.runId, String(opts.slot));
  mkdirSync(dir, { recursive: true });
  const stdoutPath = join(dir, "stdout.txt");
  const stderrPath = join(dir, "stderr.txt");
  // File descriptors, not pipes, so a lingering grandchild can't hold the slot open.
  const outFd = openSync(stdoutPath, "w");
  const errFd = openSync(stderrPath, "w");

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sampler: Sampler | undefined;
    const start = performance.now();
    const finish = (exitCode: number | null, error?: Error, signal: string | null = null) => {
      if (settled) return;
      settled = true;
      const wallMs = performance.now() - start;
      if (timer) clearTimeout(timer);
      if (error) appendFileSync(stderrPath, `${error.message}\n`);
      const killedBy = timedOut ? null : signal;
      if (killedBy) appendFileSync(stderrPath, `killed by signal ${killedBy}\n`);
      const sampled = sampler?.stop() ?? Promise.resolve(null);
      void sampled.then((m) =>
        resolve({
          wallMs,
          exitCode: timedOut ? null : exitCode,
          timedOut,
          signal: killedBy,
          peakMemoryBytes: m?.peakBytes ?? null,
          cpuMs: m?.cpuMs ?? null,
          cpuScope: m?.cpuScope ?? null,
          stdoutPath,
          stderrPath,
          ...(opts.reported ? { reported: readReported(stdoutPath) } : {}),
        }),
      );
    };
    try {
      const child = spawn(file, args, {
        cwd: opts.cwd,
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
        shell: opts.shell ?? false,
        stdio: ["ignore", outFd, errFd],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
      closeSync(outFd);
      closeSync(errFd);
      if (child.pid !== undefined) {
        sampler = samplePeakMemory(child.pid, {
          intervalMs: opts.sampleIntervalMs ?? DEFAULT_INTERVAL_MS,
        });
      }
      child.once("error", (err) => finish(null, err));
      child.once("exit", (code, signal) => finish(code, undefined, signal));
      timer = setTimeout(() => {
        timedOut = true;
        if (child.pid !== undefined) killTree(child.pid);
      }, opts.timeoutMs);
    } catch (err) {
      closeSync(outFd);
      closeSync(errFd);
      finish(null, err instanceof Error ? err : new Error(String(err)));
    }
  });
}
