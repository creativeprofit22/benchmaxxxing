// Slot loop with a busy-machine guard: a slot run while the machine was busy is not counted,
// only that slot goes again at the end of the queue, and after maxRequeues re-runs it is dropped.
import { busyBetween, osLoadSource, type LoadSource } from "./load.ts";
import type { Slot } from "./schedule.ts";

// cpuMs: CPU time of the child's whole process tree when a caller can measure it (runSlot can't);
// the only place own CPU time is read from, so it never lives on the result itself.
export type SlotRun<R> = { result: R; cpuMs?: number | undefined };

export type KeptResult<R> = { slot: Slot; result: R; attempt: number };

export type DisturbedRun<R> = {
  slot: Slot;
  result: R;
  attempt: number;
  beforeBusy: number;
  duringBusy: number;
  requeued: boolean;
};

export type LoopOutcome<R> = {
  results: KeptResult<R>[];
  disturbed: DisturbedRun<R>[];
  dropped: Slot[];
};

export type LoopOptions = {
  load?: LoadSource;
  sleep?: (ms: number) => Promise<unknown>;
  threshold?: number;
  maxRequeues?: number;
  beforeGapMs?: number;
  // false: only the window before a run is checked, for commands whose work runs in processes
  // outside their own tree (a launched app's helpers), whose CPU can't be taken out.
  checkDuring?: boolean;
};

export async function runSlots<R>({
  slots,
  runOne,
  load = osLoadSource,
  sleep = (ms) => Bun.sleep(ms),
  threshold = 50,
  maxRequeues = 3,
  beforeGapMs = 100,
  checkDuring = true,
  onKept,
  prepare,
  finish,
}: LoopOptions & {
  slots: readonly Slot[];
  runOne: (slot: Slot) => Promise<SlotRun<R>>;
  // Called as each result is kept, before the next slot runs.
  onKept?: (kept: KeptResult<R>) => void;
  // Untimed steps around each run (a build, a cache wipe); outside the busy windows so their
  // own load never makes the machine look busy.
  prepare?: (slot: Slot) => Promise<void>;
  finish?: (slot: Slot, result: R) => Promise<void>;
}): Promise<LoopOutcome<R>> {
  if (!(threshold >= 0 && threshold <= 100))
    throw new RangeError(`threshold must be 0-100, got ${threshold}`);
  if (!Number.isInteger(maxRequeues) || maxRequeues < 0)
    throw new RangeError(`maxRequeues must be a whole number >= 0, got ${maxRequeues}`);
  if (!(beforeGapMs >= 0)) throw new RangeError(`beforeGapMs must be >= 0, got ${beforeGapMs}`);

  const queue = slots.map((slot) => ({ slot, attempt: 0 }));
  const out: LoopOutcome<R> = { results: [], disturbed: [], dropped: [] };
  for (let i = 0; i < queue.length; i++) {
    const { slot, attempt } = queue[i]!;
    await prepare?.(slot);
    const t0 = load.snapshot();
    await sleep(beforeGapMs);
    const t1 = load.snapshot();
    const beforeBusy = busyBetween(t0, t1);
    const { result, cpuMs } = await runOne(slot);
    const duringBusy = busyBetween(t1, load.snapshot(), cpuMs);
    await finish?.(slot, result);
    // A busy machine taints any outcome, timeouts and failures included; on an idle one they count.
    if (beforeBusy <= threshold && (!checkDuring || duringBusy <= threshold)) {
      const kept = { slot, result, attempt };
      out.results.push(kept);
      onKept?.(kept);
      continue;
    }
    const requeued = attempt < maxRequeues;
    out.disturbed.push({ slot, result, attempt, beforeBusy, duringBusy, requeued });
    if (requeued) queue.push({ slot, attempt: attempt + 1 });
    else out.dropped.push(slot);
  }
  return out;
}
