// How busy counts as "busy" on this machine, and how long to wait for it to calm down.
import { median } from "./stats.ts";

export const BUSY_LINE_MIN = 50;
export const BUSY_LINE_MAX = 90;
// How far above its own idle level the machine may sit before a run counts as disturbed.
export const BUSY_LINE_MARGIN = 25;
export const QUIET_WAIT_MIN_MS = 5_000;
export const QUIET_WAIT_MAX_MS = 60_000;
export const QUIET_WAIT_SHARE = 0.25;

// The idle level: the median of the reading just taken and the remembered ones.
export function idleLevel(now: number | undefined, remembered: readonly number[] = []): number {
  const xs = [...remembered, ...(now === undefined ? [] : [now])].filter(
    (x) => Number.isFinite(x) && x >= 0 && x <= 100,
  );
  return median(xs) ?? 0;
}

export function busyLine(idle: number): number {
  const base = Number.isFinite(idle) ? idle : 0;
  return Math.min(BUSY_LINE_MAX, Math.max(BUSY_LINE_MIN, base + BUSY_LINE_MARGIN));
}

// A quarter of the command's usual run time, between 5 s and 60 s; 5 s when it is not known yet.
export function maxQuietWaitMs(usualMs: number | undefined): number {
  if (usualMs === undefined || !Number.isFinite(usualMs) || usualMs <= 0) return QUIET_WAIT_MIN_MS;
  return Math.min(QUIET_WAIT_MAX_MS, Math.max(QUIET_WAIT_MIN_MS, usualMs * QUIET_WAIT_SHARE));
}
