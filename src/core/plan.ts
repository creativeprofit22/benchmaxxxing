// Pilot sizing for bench run's stopping rule: how many paired runs the confidence sequence in
// sequential.ts needs before its range is narrow enough, and how narrow it gets at a given count.
import { sequentialHalfwidth, SEQUENTIAL_DEFAULTS } from "./sequential.ts";
import { mean, stddev } from "./stats.ts";

// Coefficient of variation: spread as a share of the mean; undefined on fewer than 2 values or mean 0.
export function cvOf(values: readonly number[]): number | undefined {
  const m = mean(values);
  const s = stddev(values);
  if (m === undefined || s === undefined || m === 0) return undefined;
  return s / Math.abs(m);
}

// The half-width bench run's range has after n paired runs whose differences vary by sd.
export function sequentialDetectable(sd: number, n: number, alpha: number, tuning: number): number {
  return sequentialHalfwidth(sd * sd, n, alpha, tuning);
}

// Smallest n (at least the stop rule's minRuns) whose half-width is within target.
export function sequentialRunsFor(
  sd: number,
  target: number,
  alpha: number,
  tuning: number,
  minRuns: number = SEQUENTIAL_DEFAULTS.minRuns,
): number | undefined {
  if (!(target > 0) || !Number.isFinite(sd) || sd < 0) return undefined;
  const fits = (n: number) => sequentialDetectable(sd, n, alpha, tuning) <= target;
  if (fits(minRuns)) return minRuns;
  let lo = minRuns;
  let hi = minRuns * 2;
  while (!fits(hi)) {
    lo = hi;
    hi *= 2;
    if (hi > Number.MAX_SAFE_INTEGER) return undefined;
  }
  // Invariant: lo doesn't fit, hi does.
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

// Root-mean-square of each item's own CV, so items that simply differ in size don't count as noise.
export function pooledCv(byItem: Readonly<Record<string, readonly number[]>>): number | undefined {
  const cvs = Object.values(byItem)
    .map(cvOf)
    .filter((cv): cv is number => cv !== undefined);
  if (cvs.length === 0) return undefined;
  return Math.sqrt(cvs.reduce((s, cv) => s + cv * cv, 0) / cvs.length);
}
