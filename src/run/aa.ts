// A/A noise check: the baseline runs as both "A" and "B" before any real comparison.
// If the same thing can't match itself, the machine is too noisy for a verdict.
import { pairedBootstrap, type ByItem } from "../core/stats.ts";
import { noiseFromAA } from "../core/verdict.ts";
import { metricReading, type Metric, type Readings, type SlotResult } from "./command.ts";
import { runSlots, type KeptResult, type LoopOptions, type SlotRun } from "./loop.ts";
import { buildSchedule, type Slot } from "./schedule.ts";

type Timing = Pick<SlotResult, "wallMs" | "exitCode" | "timedOut" | "signal"> & Readings;

// disturbed: runs taken while the machine was busy; dropped: slots given up on after every re-run was busy;
// busyKept: busy runs kept anyway once their re-runs ran out (they are in disturbed too);
// unknown: good runs left out because the metric had no reading; tooSmall: left out because it read 0.
type BusyCounts = {
  disturbed: number;
  dropped: number;
  busyKept: number;
  unknown: number;
  tooSmall: number;
};

export type NoiseCheck =
  | ({ ok: true; noise: number } & BusyCounts)
  | ({ ok: false; verdict: string; reason: string } & BusyCounts);

export type NoiseCheckArgs<R extends Timing = Timing> = LoopOptions<R> & {
  baseline: string;
  items: readonly string[];
  repeats: number;
  warmupRepeats?: number;
  seed: number;
  // What is compared; wall time unless set.
  metric?: Metric;
  // Runs the baseline for the slot's item; slot.candidate is only the "A" or "B" label.
  runOne: (slot: Slot, baseline: string) => Promise<SlotRun<R>>;
  onKept?: (kept: KeptResult<R>) => void;
  prepare?: (slot: Slot) => Promise<void>;
  finish?: (slot: Slot, result: R) => Promise<void>;
};

const succeeded = (r: Timing): boolean =>
  r.exitCode === 0 && !r.timedOut && r.signal === null && Number.isFinite(r.wallMs);

export async function checkNoise<R extends Timing>({
  baseline,
  items,
  repeats,
  warmupRepeats = 0,
  seed,
  metric = "wallMs",
  runOne,
  ...loop
}: NoiseCheckArgs<R>): Promise<NoiseCheck> {
  const slots = buildSchedule({ candidates: ["A", "B"], items, repeats, warmupRepeats, seed });
  const { results, disturbed, dropped, busyKept } = await runSlots({
    ...loop,
    slots,
    runOne: (slot) => runOne(slot, baseline),
  });
  const sides: Record<"A" | "B", Record<string, number[]>> = { A: {}, B: {} };
  let unknown = 0;
  let tooSmall = 0;
  for (const { slot, result } of results) {
    if (slot.phase !== "measure" || !succeeded(result)) continue;
    const value = metricReading(result, metric);
    if (value === "missing") unknown++;
    else if (value === "too-small") tooSmall++;
    else (sides[slot.candidate as "A" | "B"][slot.item] ??= []).push(value);
  }
  const ci = pairedBootstrap(sides.A as ByItem, sides.B as ByItem, { seed });
  const aa = noiseFromAA(ci);
  const counts = {
    disturbed: disturbed.length,
    dropped: dropped.length,
    busyKept,
    unknown,
    tooSmall,
  };
  if (aa.passed && aa.noise !== undefined) return { ok: true, noise: aa.noise, ...counts };
  const reason =
    dropped.length > 0
      ? `${dropped.length} run(s) dropped because the machine stayed busy`
      : aa.reason;
  return {
    ok: false,
    verdict: `machine too noisy: ${reason}. Close heavy programs and try again.`,
    reason,
    ...counts,
  };
}

// The comparison only runs once the A/A check passes, and gets the measured noise for classifyChange.
export async function compareAfterAA<T, R extends Timing = Timing>({
  compare,
  ...args
}: NoiseCheckArgs<R> & { compare: (noise: number) => Promise<T> }): Promise<
  | ({ ok: true; noise: number; result: T } & BusyCounts)
  | ({ ok: false; verdict: string; reason: string } & BusyCounts)
> {
  const aa = await checkNoise(args);
  if (!aa.ok) return aa;
  return { ...aa, result: await compare(aa.noise) };
}
