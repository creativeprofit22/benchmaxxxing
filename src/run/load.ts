// The real LoadSampler: CPU busy % from the change in os.cpus() times between samples.
import { cpus } from "node:os";
import type { LoadSampler } from "../contract/types.ts";

type Times = { busy: number; total: number };

function readTimes(): Times {
  let busy = 0;
  let total = 0;
  for (const { times } of cpus()) {
    const all = times.user + times.nice + times.sys + times.idle + times.irq;
    total += all;
    busy += all - times.idle;
  }
  return { busy, total };
}

export function osLoadSampler(firstGapMs = 100): LoadSampler {
  let last: Times | undefined;
  return {
    async sample() {
      if (!last) {
        last = readTimes();
        await Bun.sleep(firstGapMs);
      }
      const now = readTimes();
      const total = now.total - last.total;
      const busy = now.busy - last.busy;
      last = now;
      if (total <= 0) return 0;
      return Math.min(100, Math.max(0, (busy / total) * 100));
    },
  };
}

// Raw tick totals (ms, summed across cores) so callers can diff any two moments.
export type CpuTicks = { busyMs: number; totalMs: number };

type CpuInfo = { times: { user: number; nice: number; sys: number; idle: number; irq: number } };

export function sampleLoad(read: () => readonly CpuInfo[] = cpus): CpuTicks {
  let busyMs = 0;
  let totalMs = 0;
  for (const { times } of read()) {
    const all = times.user + times.nice + times.sys + times.idle + times.irq;
    totalMs += all;
    busyMs += all - times.idle;
  }
  return { busyMs, totalMs };
}

// Busy % between two snapshots; ownCpuMs (the candidate's own CPU time) is taken out when known.
export function busyBetween(a: CpuTicks, b: CpuTicks, ownCpuMs?: number): number {
  const total = b.totalMs - a.totalMs;
  if (!(total > 0)) return 0;
  let busy = b.busyMs - a.busyMs;
  if (ownCpuMs !== undefined && Number.isFinite(ownCpuMs)) busy -= ownCpuMs;
  return Math.min(100, Math.max(0, (busy / total) * 100));
}

export type LoadSource = { snapshot(): CpuTicks };

export const osLoadSource: LoadSource = { snapshot: () => sampleLoad() };
