// Pilot sizing, ported from the bench kit's pilotRepetitions: n = ceil((z·CV / e)²), without its
// 30-run cap, plus the inverse: the smallest relative difference n runs can detect.
import { mean, stddev } from "./stats.ts";

export type PilotRunsOptions = { z: number; relativeError: number; min?: number };

// Coefficient of variation: spread as a share of the mean; undefined on fewer than 2 values or mean 0.
export function cvOf(values: readonly number[]): number | undefined {
  const m = mean(values);
  const s = stddev(values);
  if (m === undefined || s === undefined || m === 0) return undefined;
  return s / Math.abs(m);
}

export function runsForCv(
  cv: number,
  { z, relativeError, min = 3 }: PilotRunsOptions,
): number | undefined {
  if (!(relativeError > 0)) return undefined;
  // Rounded first so float dust (49.000000000000004²) doesn't add a whole run.
  const raw = Math.ceil(Number((((z * cv) / relativeError) ** 2).toFixed(9)));
  return Math.max(min, raw);
}

export function pilotRuns(
  values: readonly number[],
  opts: PilotRunsOptions,
): { cv: number | undefined; runs: number | undefined } {
  const cv = cvOf(values);
  return { cv, runs: cv === undefined ? undefined : runsForCv(cv, opts) };
}

export function detectableEffect(cv: number, n: number, z: number): number {
  return (z * cv) / Math.sqrt(n);
}

// Root-mean-square of each item's own CV, so items that simply differ in size don't count as noise.
export function pooledCv(byItem: Readonly<Record<string, readonly number[]>>): number | undefined {
  const cvs = Object.values(byItem)
    .map(cvOf)
    .filter((cv): cv is number => cv !== undefined);
  if (cvs.length === 0) return undefined;
  return Math.sqrt(cvs.reduce((s, cv) => s + cv * cv, 0) / cvs.length);
}
