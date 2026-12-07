// Always-valid confidence sequences (Waudby-Smith et al. 2021, eq. 9) and a stop rule that can be
// checked after every batch. Maths ported from GrowthBook gbstats (MIT), sequential_rho/halfwidth.
import { mean, stddev } from "./stats.ts";

export type StopDecision = "win" | "loss" | "even" | "continue" | "max-reached";

export interface SequenceOptions {
  alpha?: number;
  tuning?: number;
}

export interface Sequence {
  lower: number | undefined;
  upper: number | undefined;
  n: number;
  mean: number | undefined;
  halfwidth: number | undefined;
}

export interface StopOptions extends SequenceOptions {
  minEffect: number;
  maxRuns: number;
  minRuns?: number;
}

export interface StopResult {
  decision: StopDecision;
  reason: string;
  lower: number | undefined;
  upper: number | undefined;
  n: number;
}

// Benchmarks settle in tens to hundreds of runs; the interval is tightest near `tuning` runs.
export const SEQUENTIAL_DEFAULTS = Object.freeze({ alpha: 0.05, tuning: 100, minRuns: 10 });

function checkSequenceOptions(alpha: number, tuning: number): void {
  if (!(alpha > 0 && alpha < 1)) throw new Error(`alpha needs 0 < alpha < 1, got ${alpha}`);
  if (!(tuning > 0 && Number.isFinite(tuning))) {
    throw new Error(`tuning needs a positive finite number, got ${tuning}`);
  }
}

export function sequentialRho(alpha: number, tuning: number): number {
  checkSequenceOptions(alpha, tuning);
  const l = -2 * Math.log(alpha);
  return Math.sqrt((l + Math.log(l + 1)) / tuning);
}

// s2 is the variance of a single difference, not of the mean.
export function sequentialHalfwidth(s2: number, n: number, alpha: number, tuning: number): number {
  const rho = sequentialRho(alpha, tuning);
  const v = n * rho * rho + 1;
  return Math.sqrt(s2) * Math.sqrt((2 * v * Math.log(Math.sqrt(v) / alpha)) / (n * rho) ** 2);
}

export function confidenceSequence(diffs: readonly number[], opts: SequenceOptions = {}): Sequence {
  const alpha = opts.alpha ?? SEQUENTIAL_DEFAULTS.alpha;
  const tuning = opts.tuning ?? SEQUENTIAL_DEFAULTS.tuning;
  checkSequenceOptions(alpha, tuning);
  const n = diffs.length;
  const none = { lower: undefined, upper: undefined, n, mean: undefined, halfwidth: undefined };
  if (n < 2 || !diffs.every((d) => typeof d === "number" && Number.isFinite(d))) return none;
  const m = mean(diffs);
  const sd = stddev(diffs);
  if (m === undefined || sd === undefined) return none;
  const halfwidth = sequentialHalfwidth(sd * sd, n, alpha, tuning);
  if (!Number.isFinite(halfwidth)) return none;
  return { lower: m - halfwidth, upper: m + halfwidth, n, mean: m, halfwidth };
}

const fmt = (x: number): string => String(Number(x.toPrecision(3)));

export function decideStop(diffs: readonly number[], opts: StopOptions): StopResult {
  const { minEffect, maxRuns } = opts;
  const minRuns = opts.minRuns ?? SEQUENTIAL_DEFAULTS.minRuns;
  if (!(minEffect >= 0 && Number.isFinite(minEffect))) {
    throw new Error(`minEffect needs a finite number of at least 0, got ${minEffect}`);
  }
  if (!(Number.isInteger(minRuns) && minRuns >= 2)) {
    throw new Error(`minRuns needs an integer of at least 2, got ${minRuns}`);
  }
  if (!(Number.isInteger(maxRuns) && maxRuns >= minRuns)) {
    throw new Error(`maxRuns needs an integer of at least minRuns (${minRuns}), got ${maxRuns}`);
  }
  const { lower, upper, n } = confidenceSequence(diffs, opts);
  const out = (decision: StopDecision, reason: string): StopResult => ({
    decision,
    reason,
    lower,
    upper,
    n,
  });
  if (n < minRuns || lower === undefined || upper === undefined) {
    const why =
      n < minRuns
        ? `only ${n} of at least ${minRuns} runs so far`
        : `no valid range yet: fewer than 2 runs or a run with a missing or broken value`;
    return n >= maxRuns
      ? out("max-reached", `reached the limit of ${maxRuns} runs with ${why}`)
      : out("continue", `keep going: ${why}`);
  }
  const range = `${fmt(lower)} to ${fmt(upper)}`;
  if (lower > 0) {
    return out(
      "win",
      `candidate is better: the whole range ${range} is above zero after ${n} runs`,
    );
  }
  if (upper < 0) {
    return out(
      "loss",
      `candidate is worse: the whole range ${range} is below zero after ${n} runs`,
    );
  }
  if (-minEffect <= lower && upper <= minEffect) {
    return out(
      "even",
      `no meaningful difference: the whole range ${range} sits within ±${fmt(minEffect)} after ${n} runs`,
    );
  }
  if (n >= maxRuns) {
    return out(
      "max-reached",
      `reached the limit of ${maxRuns} runs without a clear answer: the range ${range} still includes zero`,
    );
  }
  return out("continue", `keep going: the range ${range} still includes zero after ${n} runs`);
}
