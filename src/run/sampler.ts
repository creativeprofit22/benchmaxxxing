// Peak memory and CPU time of a slot's process, ported from the bench kit's sampler.mjs.
// Memory is SAMPLED: a spike shorter than the poll interval can be missed, and no reading
// at all means unknown (null), never 0.
//
// Per platform:
//   win32  the child goes into a new job object right after spawn, so processes it starts join
//          it too (one started in the microseconds before that escapes). Peak memory is the
//          largest of the summed working sets per poll and any process's own peak working set;
//          CPU is the job's exact user + kernel time, exited processes included ("tree").
//          If the job can't be set up on x64, the direct child is read instead ("child").
//          On Windows other than x64 kernel32 isn't loaded: memory and CPU are unknown (null).
//   linux  /proc/<pid>/status VmHWM (the kernel's own peak) and /proc/<pid>/stat CPU ("child")
//   other  ps -o rss= (current resident size); no CPU
// Timers and probes are injectable for tests.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import * as win32 from "./win32.ts";

export const DEFAULT_INTERVAL_MS = 50;

// Whose CPU time cpuMs covers: the whole process tree, or only the direct child.
export type CpuScope = "tree" | "child";
export type ProbeReading = { bytes?: number | undefined; cpuMs?: number | undefined };
export type Probe = (pid: number) => Promise<ProbeReading | undefined>;
export type MemoryReading = {
  peakBytes: number | null;
  cpuMs: number | null;
  cpuScope: CpuScope | null;
  polls: number;
  readings: number;
  intervalMs: number;
  method: string;
  label: string;
};
export type Sampler = { stop: () => Promise<MemoryReading> };

export type PollOptions = {
  intervalMs?: number;
  probe: Probe;
  method: string;
  // Scope of the cpuMs the probe returns; ignored when it returns none.
  cpuScope?: CpuScope;
  tree?: boolean;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

const usable = (n: number | null | undefined): n is number =>
  typeof n === "number" && Number.isFinite(n) && n > 0;
const label = (ms: number, tree: boolean) =>
  `sampled, ${ms} ms resolution, ${tree ? "whole process tree" : "direct process only"}`;

// Linux reports CPU in clock ticks; 100 per second on every mainstream kernel build.
const LINUX_TICKS_PER_SECOND = 100;

const linuxProbe: Probe = async (pid) => {
  const out: ProbeReading = {};
  try {
    const text = await readFile(`/proc/${pid}/status`, "utf8");
    const kb = /^VmHWM:\s+(\d+)\s+kB/m.exec(text)?.[1] ?? /^VmRSS:\s+(\d+)\s+kB/m.exec(text)?.[1];
    if (kb !== undefined) out.bytes = Number(kb) * 1024;
  } catch {
    return undefined;
  }
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    // Fields after the ")" closing the command name: state is 0, utime 11, stime 12.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = Number(fields[11]) + Number(fields[12]);
    if (Number.isFinite(ticks)) out.cpuMs = (ticks * 1000) / LINUX_TICKS_PER_SECOND;
  } catch {
    // Memory alone is still a reading.
  }
  return out;
};

const psProbe: Probe = (pid) =>
  new Promise((resolve) => {
    execFile(
      "ps",
      ["-o", "rss=", "-p", String(pid)],
      { windowsHide: true, timeout: 5_000 },
      (error, stdout) => {
        const kb = Number(String(stdout).trim());
        resolve(error || !Number.isFinite(kb) || kb <= 0 ? undefined : { bytes: kb * 1024 });
      },
    );
  });

export function pollPeakMemory(pid: number, options: PollOptions): Sampler {
  const {
    intervalMs = DEFAULT_INTERVAL_MS,
    probe,
    method,
    cpuScope = "child",
    tree = false,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  } = options;
  let peak: number | null = null;
  let cpuMs: number | null = null;
  let polls = 0;
  let readings = 0;
  let stopped = false;
  let handle: unknown;
  let inFlight: Promise<void> = Promise.resolve();

  const tick = () => {
    if (stopped) return;
    inFlight = (async () => {
      polls++;
      let r: ProbeReading | undefined;
      try {
        r = await probe(pid);
      } catch {
        r = undefined;
      }
      if (usable(r?.bytes)) {
        readings++;
        if (peak === null || r.bytes > peak) peak = r.bytes;
      }
      // CPU time only grows, so the last reading is the best one.
      if (r?.cpuMs !== undefined && Number.isFinite(r.cpuMs) && r.cpuMs >= 0) cpuMs = r.cpuMs;
    })();
    void inFlight.then(() => {
      if (!stopped) handle = setTimer(tick, intervalMs);
    });
  };
  tick();

  return {
    async stop() {
      stopped = true;
      clearTimer(handle);
      await inFlight;
      return {
        peakBytes: peak,
        cpuMs,
        cpuScope: cpuMs === null ? null : cpuScope,
        polls,
        readings,
        intervalMs,
        method,
        label: label(intervalMs, tree),
      };
    },
  };
}

const maxOf = (a: number | null, b: number | null): number | null =>
  usable(a) ? (usable(b) ? Math.max(a, b) : a) : usable(b) ? b : null;

function windowsSampler(pid: number, intervalMs: number): Sampler {
  const root = win32.openProcess(pid, true);
  const job = root ? win32.createJob() : null;
  const inJob = root !== null && job !== null && win32.assignToJob(job, root);
  // Handles stay open until stop: Windows still answers for a process that has exited.
  const handles = new Map<number, win32.Handle>();
  if (root) handles.set(pid, root);

  const peakOfHandles = (): number | null => {
    let best: number | null = null;
    for (const h of handles.values())
      best = maxOf(best, win32.memoryInfo(h)?.peakWorkingSet ?? null);
    return best;
  };

  const probe: Probe = async () => {
    if (!root) return undefined;
    if (!inJob) return { bytes: win32.memoryInfo(root)?.workingSet };
    let sum = 0;
    for (const id of win32.jobProcessIds(job!)) {
      let h = handles.get(id);
      if (!h) {
        const opened = win32.openProcess(id);
        if (!opened) continue;
        handles.set(id, opened);
        h = opened;
      }
      sum += win32.memoryInfo(h)?.workingSet ?? 0;
    }
    return { bytes: Math.max(sum, peakOfHandles() ?? 0) };
  };

  const inner = pollPeakMemory(pid, {
    intervalMs,
    probe,
    method: inJob ? "win32-job-working-set" : "win32-working-set",
    tree: inJob,
  });
  return {
    async stop() {
      const r = await inner.stop();
      const peakBytes = maxOf(r.peakBytes, peakOfHandles());
      const cpuMs = inJob ? win32.jobCpuMs(job!) : root ? win32.processCpuMs(root) : null;
      for (const h of handles.values()) win32.closeHandle(h);
      win32.closeHandle(job);
      return {
        ...r,
        peakBytes,
        readings: r.readings + (peakBytes !== r.peakBytes ? 1 : 0),
        cpuMs,
        cpuScope: cpuMs === null ? null : inJob ? "tree" : "child",
      };
    },
  };
}

export function samplePeakMemory(
  pid: number,
  {
    intervalMs = DEFAULT_INTERVAL_MS,
    platform = process.platform,
    win32Available = win32.available,
  }: { intervalMs?: number; platform?: NodeJS.Platform; win32Available?: () => boolean } = {},
): Sampler {
  if (platform === "win32") {
    if (win32Available()) return windowsSampler(pid, intervalMs);
    // Windows has no ps, so polling would only fail to start a process every interval.
    const reading: MemoryReading = {
      peakBytes: null,
      cpuMs: null,
      cpuScope: null,
      polls: 0,
      readings: 0,
      intervalMs,
      method: "win32-unavailable",
      label: label(intervalMs, false),
    };
    return { stop: async () => reading };
  }
  if (platform === "linux") {
    return pollPeakMemory(pid, { intervalMs, probe: linuxProbe, method: "linux-vmhwm" });
  }
  return pollPeakMemory(pid, { intervalMs, probe: psProbe, method: "ps-rss" });
}
