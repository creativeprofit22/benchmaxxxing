// A run's time limit learned from good runs: this run's first, else the ones remembered for the
// same command, else a ceiling. Never under the floor, and never under twice the slowest good run.
import { median } from "./stats.ts";

export const TIME_LIMIT_FLOOR_MS = 30_000;

export function timeLimitMs({
  goodMs,
  rememberedMs = [],
  factor,
  ceilingMs,
  floorMs = TIME_LIMIT_FLOOR_MS,
}: {
  goodMs: readonly number[];
  rememberedMs?: readonly number[];
  factor: number;
  ceilingMs: number;
  floorMs?: number;
}): number {
  if (!Number.isFinite(factor) || factor <= 0) {
    throw new RangeError(`timeout factor must be a positive number, got ${factor}`);
  }
  if (!Number.isFinite(ceilingMs) || ceilingMs <= 0) {
    throw new RangeError(`ceilingMs must be a positive number, got ${ceilingMs}`);
  }
  const usable = (xs: readonly number[]) => xs.filter((x) => Number.isFinite(x) && x > 0);
  const own = usable(goodMs);
  const from = own.length > 0 ? own : usable(rememberedMs);
  const base = median(from);
  if (base === undefined) return ceilingMs;
  return Math.max(base * factor, Math.max(...from) * 2, floorMs);
}
