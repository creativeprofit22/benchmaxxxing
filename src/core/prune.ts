// Early drop of a candidate that is clearly worse than the current best, task by task.
// Rules (task pairing, zsplit zeros, non-finite never prunes, average-is-best guard) follow
// Optuna's WilcoxonPruner (MIT): https://github.com/optuna/optuna/blob/a2b99b25/optuna/pruners/_wilcoxon.py
// Higher score is better.

export interface Pair {
  candidate: number;
  best: number;
}

export type PairsByTask = Readonly<Record<string, Pair>>;

export interface WilcoxonResult {
  statistic: number;
  p: number;
  n: number;
  method: "exact" | "normal";
}

export interface PruneOptions {
  pThreshold?: number;
  minTasks?: number;
  totalTasks?: number;
}

export interface PruneResult {
  prune: boolean;
  p: number | undefined;
  n: number;
  threshold: number;
  reason: string;
}

export const PRUNE_DEFAULTS = Object.freeze({ pThreshold: 0.1, minTasks: 5 });

const EXACT_BELOW = 10;

// Numerical Recipes erfcc (Chebyshev fit), absolute error below 1.2e-7.
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const poly =
    -z * z -
    1.26551223 +
    t *
      (1.00002368 +
        t *
          (0.37409196 +
            t *
              (0.09678418 +
                t *
                  (-0.18628806 +
                    t *
                      (0.27886807 +
                        t *
                          (-1.13520398 +
                            t * (1.48851587 + t * (-0.82215223 + t * 0.17087277))))))));
  const ans = t * Math.exp(poly);
  return x >= 0 ? ans : 2 - ans;
}

export function normalCdf(x: number): number {
  return 0.5 * erfc(-x / Math.SQRT2);
}

// Average ranks of |d| (1-based) plus the sizes of tied groups.
function rankAbs(diffs: readonly number[]): { ranks: number[]; ties: number[] } {
  const order = diffs.map((_, i) => i).sort((a, b) => Math.abs(diffs[a]!) - Math.abs(diffs[b]!));
  const ranks = new Array<number>(diffs.length);
  const ties: number[] = [];
  let i = 0;
  while (i < order.length) {
    let j = i;
    const v = Math.abs(diffs[order[i]!]!);
    while (j + 1 < order.length && Math.abs(diffs[order[j + 1]!]!) === v) j++;
    const avg = (i + j + 2) / 2;
    for (let k = i; k <= j; k++) ranks[order[k]!] = avg;
    ties.push(j - i + 1);
    i = j + 1;
  }
  return { ranks, ties };
}

// One-sided test that the candidate is worse: small p means candidate < best.
export function wilcoxonSignedRank(pairs: readonly Pair[]): WilcoxonResult {
  const diffs = pairs.map((x) => x.candidate - x.best);
  const n = diffs.length;
  const method = n < EXACT_BELOW ? "exact" : "normal";
  if (n === 0) return { statistic: 0, p: 1, n, method };
  const { ranks, ties } = rankAbs(diffs);
  let statistic = 0;
  let zeroHalf = 0;
  const nonzeroRanks: number[] = [];
  for (let i = 0; i < n; i++) {
    if (diffs[i]! > 0) statistic += ranks[i]!;
    if (diffs[i] === 0) zeroHalf += ranks[i]! / 2;
    else nonzeroRanks.push(ranks[i]!);
  }
  statistic += zeroHalf;
  if (nonzeroRanks.length === 0) return { statistic, p: 1, n, method };

  if (method === "exact") {
    const m = nonzeroRanks.length;
    const patterns = 1 << m;
    let atMost = 0;
    for (let mask = 0; mask < patterns; mask++) {
      let s = zeroHalf;
      for (let k = 0; k < m; k++) if (mask & (1 << k)) s += nonzeroRanks[k]!;
      if (s <= statistic + 1e-9) atMost++;
    }
    return { statistic, p: atMost / patterns, n, method };
  }

  const expected = (n * (n + 1)) / 4;
  let variance = (n * (n + 1) * (2 * n + 1)) / 24;
  for (const t of ties) variance -= (t * t * t - t) / 48;
  if (!(variance > 0)) return { statistic, p: 1, n, method };
  const p = normalCdf((statistic - expected) / Math.sqrt(variance));
  return { statistic, p: Math.min(1, Math.max(0, p)), n, method };
}

// Keeps only tasks both sides have a score for.
export function pairByTask(
  candidate: Readonly<Record<string, number>>,
  best: Readonly<Record<string, number>>,
): PairsByTask {
  const out: Record<string, Pair> = {};
  for (const task of Object.keys(candidate)) {
    if (Object.hasOwn(best, task)) out[task] = { candidate: candidate[task]!, best: best[task]! };
  }
  return out;
}

function checkOptions(pThreshold: number, minTasks: number, totalTasks: number | undefined): void {
  if (!(pThreshold >= 0 && pThreshold <= 1)) {
    throw new Error(`pThreshold needs 0 <= pThreshold <= 1, got ${pThreshold}`);
  }
  if (!(Number.isInteger(minTasks) && minTasks >= 1)) {
    throw new Error(`minTasks needs a whole number of at least 1, got ${minTasks}`);
  }
  if (totalTasks !== undefined) {
    if (!Number.isInteger(totalTasks)) {
      throw new Error(`totalTasks needs a whole number, got ${totalTasks}`);
    }
    if (totalTasks < minTasks) {
      throw new Error(`totalTasks (${totalTasks}) can't be below minTasks (${minTasks})`);
    }
  }
}

export function shouldPrune(pairsByTask: PairsByTask, opts: PruneOptions = {}): PruneResult {
  const pThreshold = opts.pThreshold ?? PRUNE_DEFAULTS.pThreshold;
  const minTasks = opts.minTasks ?? PRUNE_DEFAULTS.minTasks;
  const { totalTasks } = opts;
  checkOptions(pThreshold, minTasks, totalTasks);
  // Split over every possible check so repeated looks keep the overall false-drop rate at pThreshold.
  const threshold =
    totalTasks === undefined ? pThreshold : pThreshold / (totalTasks - minTasks + 1);
  const pairs = Object.values(pairsByTask);
  const n = pairs.length;
  const keep = (reason: string, p?: number): PruneResult => ({
    prune: false,
    p,
    n,
    threshold,
    reason,
  });

  if (pairs.some((x) => !Number.isFinite(x.candidate) || !Number.isFinite(x.best))) {
    return keep("a score is missing or not a finite number, so the candidate is kept");
  }
  const need = Math.max(2, minTasks);
  if (n < need) return keep(`only ${n} of the ${need} tasks needed so far`);
  let sum = 0;
  for (const x of pairs) sum += x.candidate - x.best;
  if (sum >= 0) return keep("the candidate's average is not below the best's");
  const { p } = wilcoxonSignedRank(pairs);
  if (p < threshold) {
    return {
      prune: true,
      p,
      n,
      threshold,
      reason: `clearly worse after ${n} tasks (p ${p.toPrecision(3)})`,
    };
  }
  return keep(`not clearly worse yet after ${n} tasks (p ${p.toPrecision(3)})`, p);
}
