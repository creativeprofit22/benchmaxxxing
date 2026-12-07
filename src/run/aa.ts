// A/A noise check: the baseline runs as both "A" and "B" before any real comparison.
// If the same thing can't match itself, the machine is too noisy for a verdict.
import { pairedBootstrap, type ByItem } from "../core/stats.ts";
import { noiseFromAA } from "../core/verdict.ts";
import type { SlotResult } from "./command.ts";
import { runSlots, type LoopOptions, type SlotRun } from "./loop.ts";
import { buildSchedule, type Slot } from "./schedule.ts";

type Timing = Pick<SlotResult, "wallMs" | "exitCode" | "timedOut" | "signal">;

export type NoiseCheck = { ok: true; noise: number } | { ok: false; verdict: string };

export type NoiseCheckArgs = LoopOptions & {
  baseline: string;
  items: readonly string[];
  repeats: number;
  warmupRepeats?: number;
  seed: number;
  // Runs the baseline for the slot's item; slot.candidate is only the "A" or "B" label.
  runOne: (slot: Slot, baseline: string) => Promise<SlotRun<Timing>>;
};

const succeeded = (r: Timing): boolean =>
  r.exitCode === 0 && !r.timedOut && r.signal === null && Number.isFinite(r.wallMs);

export async function checkNoise({
  baseline,
  items,
  repeats,
  warmupRepeats = 0,
  seed,
  runOne,
  ...loop
}: NoiseCheckArgs): Promise<NoiseCheck> {
  const slots = buildSchedule({ candidates: ["A", "B"], items, repeats, warmupRepeats, seed });
  const { results } = await runSlots({ ...loop, slots, runOne: (slot) => runOne(slot, baseline) });
  const sides: Record<"A" | "B", Record<string, number[]>> = { A: {}, B: {} };
  for (const { slot, result } of results) {
    if (slot.phase !== "measure" || !succeeded(result)) continue;
    (sides[slot.candidate as "A" | "B"][slot.item] ??= []).push(result.wallMs);
  }
  const ci = pairedBootstrap(sides.A as ByItem, sides.B as ByItem, { seed });
  const aa = noiseFromAA(ci);
  if (aa.passed && aa.noise !== undefined) return { ok: true, noise: aa.noise };
  return {
    ok: false,
    verdict: `machine too noisy: ${aa.reason}. Close heavy programs and try again.`,
  };
}

// The comparison only runs once the A/A check passes, and gets the measured noise for classifyChange.
export async function compareAfterAA<T>({
  compare,
  ...args
}: NoiseCheckArgs & { compare: (noise: number) => Promise<T> }): Promise<
  { ok: true; noise: number; result: T } | { ok: false; verdict: string }
> {
  const aa = await checkNoise(args);
  if (!aa.ok) return aa;
  return { ok: true, noise: aa.noise, result: await compare(aa.noise) };
}
