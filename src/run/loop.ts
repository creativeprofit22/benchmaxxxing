// Slot loop with a busy-machine guard: before each run it waits for the machine to go quiet (up to
// a limit); a slot run while the machine was busy is not counted, only that slot goes again at the
// end of the queue, and after maxRequeues re-runs it is dropped, or kept and marked when keepBusy allows.
import { busyBetween, osLoadSource, type LoadSource } from "./load.ts";
import type { Slot } from "./schedule.ts";

// cpuMs: CPU time of the child's whole process tree when a caller can measure it (runSlot can't);
// the only place own CPU time is read from, so it never lives on the result itself.
export type SlotRun<R> = { result: R; cpuMs?: number | undefined };

// busy: taken on a busy machine and kept once its re-runs ran out; resumed: a stored result, not run now.
export type KeptResult<R> = {
  slot: Slot;
  result: R;
  attempt: number;
  busy?: boolean;
  resumed?: boolean;
};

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
  // Every busy run, including the ones later kept (requeued false, in busyKept).
  disturbed: DisturbedRun<R>[];
  dropped: Slot[];
  busyKept: number;
};

// Per-slot choice of checking the window during a run, told what each quiet-start run read.
export type DuringCheck = {
  checks: (slot: Slot) => boolean;
  record: (slot: Slot, duringBusy: boolean) => void;
};

export type LoopOptions<R = unknown> = {
  load?: LoadSource;
  sleep?: (ms: number) => Promise<unknown>;
  // Busy % above which a window counts as busy; per slot when a function.
  threshold?: number | ((slot: Slot) => number);
  maxRequeues?: number;
  // How often the load is read while waiting for quiet, and how long a quiet window must be.
  pollMs?: number;
  quietWindowMs?: number;
  // How long to wait for quiet before running anyway (the run then counts as busy).
  maxWaitMs?: number | ((slot: Slot) => number);
  // false: only the window before a run is checked, for commands whose work runs in processes
  // outside their own tree (a launched app's helpers), whose CPU can't be taken out.
  checkDuring?: boolean | DuringCheck;
  // A busy run whose re-runs ran out is kept (marked busy) when this says yes, else dropped.
  keepBusy?: (result: R) => boolean;
  // How long the slot waited for quiet, and whether it got it.
  onWait?: (slot: Slot, waitedMs: number, quiet: boolean) => void;
};

const resolve = (v: number | ((slot: Slot) => number), slot: Slot) =>
  typeof v === "function" ? v(slot) : v;

function checkThreshold(t: number): void {
  if (!(t >= 0 && t <= 100)) throw new RangeError(`threshold must be 0-100, got ${t}`);
}

export async function runSlots<R>({
  slots,
  runOne,
  load = osLoadSource,
  sleep = (ms) => Bun.sleep(ms),
  threshold = 50,
  maxRequeues = 3,
  pollMs = 250,
  quietWindowMs = 1000,
  maxWaitMs = 5000,
  checkDuring = true,
  keepBusy,
  onWait,
  onKept,
  prepare,
  finish,
  done,
}: LoopOptions<R> & {
  slots: readonly Slot[];
  runOne: (slot: Slot) => Promise<SlotRun<R>>;
  // Called as each result is kept, before the next slot runs.
  onKept?: (kept: KeptResult<R>) => void;
  // Untimed steps around each run (a build, a cache wipe); outside the busy windows so their
  // own load never makes the machine look busy.
  prepare?: (slot: Slot) => Promise<void>;
  finish?: (slot: Slot, result: R) => Promise<void>;
  // A stored result for this slot (from a stopped run); it is kept without running.
  done?: (slot: Slot) => { result: R; busy?: boolean } | undefined;
}): Promise<LoopOutcome<R>> {
  if (typeof threshold === "number") checkThreshold(threshold);
  if (!Number.isInteger(maxRequeues) || maxRequeues < 0)
    throw new RangeError(`maxRequeues must be a whole number >= 0, got ${maxRequeues}`);
  if (!(pollMs > 0)) throw new RangeError(`pollMs must be > 0, got ${pollMs}`);
  if (!(quietWindowMs >= 0))
    throw new RangeError(`quietWindowMs must be >= 0, got ${quietWindowMs}`);
  if (typeof maxWaitMs === "number" && !(maxWaitMs >= 0))
    throw new RangeError(`maxWaitMs must be >= 0, got ${maxWaitMs}`);
  const polls = Math.max(1, Math.round(quietWindowMs / pollMs));

  const queue = slots.map((slot) => ({ slot, attempt: 0 }));
  const out: LoopOutcome<R> = { results: [], disturbed: [], dropped: [], busyKept: 0 };
  const keepIt = (kept: KeptResult<R>) => {
    out.results.push(kept);
    onKept?.(kept);
  };
  for (let i = 0; i < queue.length; i++) {
    const { slot, attempt } = queue[i]!;
    const stored = attempt === 0 ? done?.(slot) : undefined;
    if (stored) {
      if (stored.busy) out.busyKept++;
      keepIt({
        slot,
        result: stored.result,
        attempt,
        resumed: true,
        ...(stored.busy ? { busy: true } : {}),
      });
      continue;
    }
    const line = resolve(threshold, slot);
    checkThreshold(line);
    const wait = Math.max(0, resolve(maxWaitMs, slot));
    await prepare?.(slot);
    // Wait until the last quietWindowMs were under the line, or until the wait runs out.
    const snaps = [load.snapshot()];
    let waited = 0;
    let beforeBusy = 0;
    for (;;) {
      await sleep(pollMs);
      waited += pollMs;
      snaps.push(load.snapshot());
      if (snaps.length > polls + 1) snaps.shift();
      if (snaps.length < polls + 1 && waited < wait) continue;
      beforeBusy = busyBetween(snaps[0]!, snaps.at(-1)!);
      if (beforeBusy <= line || waited >= wait) break;
    }
    const quiet = beforeBusy <= line;
    onWait?.(slot, waited, quiet);
    const t1 = snaps.at(-1)!;
    const { result, cpuMs } = await runOne(slot);
    const duringBusy = busyBetween(t1, load.snapshot(), cpuMs);
    await finish?.(slot, result);
    const during = typeof checkDuring === "boolean" ? checkDuring : checkDuring.checks(slot);
    if (quiet && typeof checkDuring !== "boolean") checkDuring.record(slot, duringBusy > line);
    // A busy machine taints any outcome, timeouts and failures included; on an idle one they count.
    if (quiet && (!during || duringBusy <= line)) {
      keepIt({ slot, result, attempt });
      continue;
    }
    const requeued = attempt < maxRequeues;
    out.disturbed.push({ slot, result, attempt, beforeBusy, duringBusy, requeued });
    if (requeued) queue.push({ slot, attempt: attempt + 1 });
    else if (keepBusy?.(result)) {
      out.busyKept++;
      keepIt({ slot, result, attempt, busy: true });
    } else out.dropped.push(slot);
  }
  return out;
}

// The automatic busy check: a candidate whose first `firstRuns` quiet-start runs all read busy
// during the run (its own launched helpers, say) switches to checking only before its runs.
export type AutoBusyCheck = {
  // Candidates checked only before their runs, from the start or after switching.
  beforeOnly: ReadonlySet<string>;
  // Candidates that switched during this run, in the order they did.
  switched: readonly string[];
  // Quiet-start runs seen per candidate and how many read busy during the run.
  seen: ReadonlyMap<string, { runs: number; busy: number }>;
  // A DuringCheck for runSlots; nameOf maps a slot to its candidate's name.
  as: (nameOf: (slot: Slot) => string) => DuringCheck;
};

export function autoBusyCheck({
  beforeOnly = [],
  firstRuns = 3,
}: { beforeOnly?: Iterable<string>; firstRuns?: number } = {}): AutoBusyCheck {
  const off = new Set(beforeOnly);
  const switched: string[] = [];
  const seen = new Map<string, { runs: number; busy: number }>();
  return {
    beforeOnly: off,
    switched,
    seen,
    as: (nameOf) => ({
      checks: (slot) => !off.has(nameOf(slot)),
      record: (slot, busy) => {
        const name = nameOf(slot);
        const s = seen.get(name) ?? { runs: 0, busy: 0 };
        seen.set(name, s);
        s.runs++;
        if (busy) s.busy++;
        if (s.runs === firstRuns && s.busy === firstRuns && !off.has(name)) {
          off.add(name);
          switched.push(name);
        }
      },
    }),
  };
}
