// Statistics ported from the bench kit. Pure; every random draw comes from an explicit seed.
// Any failed computation yields undefined bounds, never a narrow interval.
import { makeRng } from "./rng.ts";

export const DEFAULTS = Object.freeze({
  resamples: 10_000,
  seed: 0x0b00_75ed,
  level: 0.95,
});

export type Better = "lower" | "higher";
export type Scale = "ratio" | "difference";
export type StatisticFn = (xs: readonly unknown[]) => number | undefined;

const isNumber = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

export const finite = (xs: readonly unknown[]): number[] => xs.filter(isNumber);

// Hyndman–Fan type 7: linear interpolation between order statistics; p in 0..100.
export function percentile(values: readonly unknown[], p: number): number | undefined {
  const xs = finite(values).sort((a, b) => a - b);
  if (xs.length === 0 || Number.isNaN(p)) return undefined;
  const first = xs[0]!;
  const last = xs[xs.length - 1]!;
  if (p <= 0) return first;
  if (p >= 100) return last;
  const h = (xs.length - 1) * (p / 100);
  const lo = Math.floor(h);
  const a = xs[lo]!;
  const b = xs[Math.ceil(h)]!;
  return a + (h - lo) * (b - a);
}

export const median = (values: readonly unknown[]): number | undefined => percentile(values, 50);

export function mean(values: readonly unknown[]): number | undefined {
  const xs = finite(values);
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : undefined;
}

// Sample standard deviation (n − 1).
export function stddev(values: readonly unknown[]): number | undefined {
  const xs = finite(values);
  if (xs.length < 2) return undefined;
  const m = mean(xs)!;
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

// Geometric mean of positive values; undefined when any value is not positive.
export function geomean(xs: readonly number[]): number | undefined {
  if (xs.length === 0 || xs.some((x) => !(x > 0) || !Number.isFinite(x))) return undefined;
  return Math.exp(xs.reduce((s, x) => s + Math.log(x), 0) / xs.length);
}

const STATISTICS: Readonly<Record<string, StatisticFn>> = Object.freeze({
  median: (xs: readonly unknown[]) => percentile(xs, 50),
  mean: (xs: readonly unknown[]) => mean(xs),
  min: (xs: readonly unknown[]) => percentile(xs, 0),
  max: (xs: readonly unknown[]) => percentile(xs, 100),
  p90: (xs: readonly unknown[]) => percentile(xs, 90),
  p95: (xs: readonly unknown[]) => percentile(xs, 95),
  p99: (xs: readonly unknown[]) => percentile(xs, 99),
});

export type StatisticName = "median" | "mean" | "min" | "max" | "p90" | "p95" | "p99";
export type Statistic = StatisticName | StatisticFn;

function resolveStatistic(statistic: string | StatisticFn): StatisticFn {
  if (typeof statistic === "function") return statistic;
  const f = Object.hasOwn(STATISTICS, statistic) ? STATISTICS[statistic] : undefined;
  if (!f) throw new Error(`unknown statistic ${statistic}`);
  return f;
}

// Inverse standard normal CDF (Acklam, relative error < 1.2e-9); common levels use exact constants.
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) throw new Error(`normalQuantile needs 0 < p < 1, got ${p}`);
  const exact: Record<string, number> = {
    0.95: 1.6448536269514722,
    0.975: 1.959963984540054,
    0.995: 2.5758293035489004,
  };
  const key = String(Math.round(p * 1e9) / 1e9);
  if (exact[key] !== undefined) return exact[key];
  const [a0, a1, a2, a3, a4, a5] = [
    -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716,
    2.506628277459239,
  ];
  const [b0, b1, b2, b3, b4] = [
    -54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972,
    -13.28068155288572,
  ];
  const [c0, c1, c2, c3, c4, c5] = [
    -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ];
  const [d0, d1, d2, d3] = [
    0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416,
  ];
  const low = 0.02425;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c0 * q + c1) * q + c2) * q + c3) * q + c4) * q + c5) /
      ((((d0 * q + d1) * q + d2) * q + d3) * q + 1)
    );
  }
  if (p > 1 - low) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a0 * r + a1) * r + a2) * r + a3) * r + a4) * r + a5) * q) /
    (((((b0 * r + b1) * r + b2) * r + b3) * r + b4) * r + 1)
  );
}

// Two-sided z for a confidence level (0.95 → 1.96).
export const zForLevel = (level: number): number => normalQuantile(1 - (1 - level) / 2);

// Resample children with replacement at every nesting level, then flatten (Kalibera & Jones).
export function hierarchicalResample(groups: unknown, rng: () => number): unknown[] {
  const out: unknown[] = [];
  const walk = (node: unknown): void => {
    if (!Array.isArray(node)) {
      out.push(node);
      return;
    }
    if (node.length === 0) return;
    for (let i = 0; i < node.length; i++) walk(node[Math.floor(rng() * node.length)]);
  };
  walk(groups);
  return out;
}

export function flatten(node: unknown): unknown[] {
  if (!Array.isArray(node)) return [node];
  return node.flatMap(flatten);
}

export type BootstrapCi = {
  point: number | undefined;
  lower: number | undefined;
  upper: number | undefined;
  level: number;
  resamples: number;
  validResamples: number;
  seed: number;
  better: Better;
  error?: string;
};

function checkSettings(resamples: number, level: number): string | undefined {
  if (!Number.isInteger(resamples) || resamples < 1)
    return `resamples must be a positive integer, got ${resamples}`;
  if (!(level > 0 && level < 1)) return `level must be between 0 and 1, got ${level}`;
  return undefined;
}

// Percentile interval from the draws, or an error when any part of the bootstrap failed.
function interval(
  point: number | undefined,
  draws: readonly number[],
  resamples: number,
  level: number,
): { point?: number; lower?: number; upper?: number; error?: string } {
  if (point === undefined || !Number.isFinite(point))
    return { error: "the statistic could not be computed on the full data" };
  if (draws.length < resamples)
    return { error: `${resamples - draws.length} of ${resamples} resamples were invalid` };
  const alpha = (1 - level) / 2;
  return {
    point,
    lower: percentile(draws, alpha * 100),
    upper: percentile(draws, (1 - alpha) * 100),
  };
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// Bootstrap CI for statistic(baseline) / statistic(candidate), oriented so > 1 means the candidate is better.
export function bootstrapRatio(
  baseline: unknown,
  candidate: unknown,
  options: {
    statistic?: Statistic;
    better?: Better;
    resamples?: number;
    seed?: number;
    level?: number;
  } = {},
): BootstrapCi {
  const {
    statistic = "median",
    better = "lower",
    resamples = DEFAULTS.resamples,
    seed = DEFAULTS.seed,
    level = DEFAULTS.level,
  } = options;
  const base = { better, level, resamples, seed };
  const fail = (error: string, validResamples = 0): BootstrapCi => ({
    ...base,
    point: undefined,
    lower: undefined,
    upper: undefined,
    validResamples,
    error,
  });
  const bad = checkSettings(resamples, level);
  if (bad) return fail(bad);
  const draws: number[] = [];
  try {
    const f = resolveStatistic(statistic);
    const ratio = (b: readonly unknown[], c: readonly unknown[]): number | undefined => {
      const mb = f(b);
      const mc = f(c);
      if (!isNumber(mb) || !isNumber(mc) || mb === 0 || mc === 0) return undefined;
      const r = better === "higher" ? mc / mb : mb / mc;
      return Number.isFinite(r) ? r : undefined;
    };
    const point = ratio(flatten(baseline), flatten(candidate));
    const rng = makeRng(seed);
    for (let i = 0; i < resamples; i++) {
      const r = ratio(hierarchicalResample(baseline, rng), hierarchicalResample(candidate, rng));
      if (r !== undefined) draws.push(r);
    }
    const ci = interval(point, draws, resamples, level);
    if (ci.error !== undefined) return fail(ci.error, draws.length);
    return {
      ...base,
      point: ci.point,
      lower: ci.lower,
      upper: ci.upper,
      validResamples: draws.length,
    };
  } catch (e) {
    return fail(errorText(e), draws.length);
  }
}

// Item id → one value per repeat.
export type ByItem = Record<string, readonly number[]>;

export type PairedCi = BootstrapCi & {
  items: number;
  scale: Scale;
  statistic: string;
};

// Paired, item-clustered bootstrap: items share one draw for both sides, repeats are resampled
// independently. Per-item ratios aggregate by geometric mean, differences by mean.
// Oriented so > 1 (ratio) or > 0 (difference) means the candidate is better.
export function pairedBootstrap(
  reference: ByItem,
  candidate: ByItem,
  options: {
    statistic?: Statistic;
    better?: Better;
    scale?: Scale;
    resamples?: number;
    seed?: number;
    level?: number;
  } = {},
): PairedCi {
  const {
    statistic = "median",
    better = "lower",
    scale = "ratio",
    resamples = DEFAULTS.resamples,
    seed = DEFAULTS.seed,
    level = DEFAULTS.level,
  } = options;
  const base = {
    level,
    resamples,
    seed,
    items: 0,
    scale,
    better,
    statistic: typeof statistic === "function" ? "custom" : String(statistic),
  };
  const fail = (error: string, validResamples = 0, items = 0): PairedCi => ({
    ...base,
    items,
    point: undefined,
    lower: undefined,
    upper: undefined,
    validResamples,
    error,
  });
  const bad = checkSettings(resamples, level);
  if (bad) return fail(bad);
  const draws: number[] = [];
  let itemCount = 0;
  try {
    const f = resolveStatistic(statistic);
    const items = Object.keys(reference)
      .filter((id) => finite(reference[id] ?? []).length && finite(candidate[id] ?? []).length)
      .sort();
    itemCount = items.length;
    if (items.length === 0) return fail("no item has values on both sides");
    const effect = (r: readonly number[], c: readonly number[]): number | undefined => {
      const a = f(r);
      const b = f(c);
      if (!isNumber(a) || !isNumber(b)) return undefined;
      if (scale === "difference") return better === "higher" ? b - a : a - b;
      if (a <= 0 || b <= 0) return undefined;
      return better === "higher" ? b / a : a / b;
    };
    const aggregate = (effects: readonly (number | undefined)[]): number | undefined => {
      if (!effects.every(isNumber)) return undefined;
      return scale === "difference" ? mean(effects) : geomean(effects as number[]);
    };
    const values = items.map((id) => ({
      r: finite(reference[id] ?? []),
      c: finite(candidate[id] ?? []),
    }));
    const point = aggregate(values.map((v) => effect(v.r, v.c)));
    const rng = makeRng(seed);
    const draw = (xs: readonly number[]): number[] =>
      xs.map(() => xs[Math.floor(rng() * xs.length)]!);
    for (let i = 0; i < resamples; i++) {
      const effects: (number | undefined)[] = [];
      for (let k = 0; k < values.length; k++) {
        const v = values[Math.floor(rng() * values.length)]!;
        effects.push(effect(draw(v.r), draw(v.c)));
      }
      const e = aggregate(effects);
      if (e !== undefined && Number.isFinite(e)) draws.push(e);
    }
    const ci = interval(point, draws, resamples, level);
    if (ci.error !== undefined) return fail(ci.error, draws.length, itemCount);
    return {
      ...base,
      items: itemCount,
      point: ci.point,
      lower: ci.lower,
      upper: ci.upper,
      validResamples: draws.length,
    };
  } catch (e) {
    return fail(errorText(e), draws.length, itemCount);
  }
}

export type WilsonCi = {
  rate: number | undefined;
  lower: number | undefined;
  upper: number | undefined;
  n: number;
  level: number;
};

// Wilson score interval for a proportion; sensible at 0 and n.
export function wilson(successes: number, n: number, level: number = DEFAULTS.level): WilsonCi {
  const valid =
    Number.isInteger(successes) &&
    Number.isInteger(n) &&
    n > 0 &&
    successes >= 0 &&
    successes <= n &&
    level > 0 &&
    level < 1;
  if (!valid) return { rate: undefined, lower: undefined, upper: undefined, n, level };
  const z = zForLevel(level);
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return {
    rate: p,
    lower: successes === 0 ? 0 : Math.max(0, centre - half),
    upper: successes === n ? 1 : Math.min(1, centre + half),
    n,
    level,
  };
}

// Unbiased pass@k (Chen et al. 2021): chance at least one of k attempts drawn from n with c passes succeeds.
export function passAtK(n: number, c: number, k: number): number | undefined {
  if (!Number.isInteger(n) || !Number.isInteger(c) || !Number.isInteger(k)) return undefined;
  if (n < 1 || k < 1 || k > n || c < 0 || c > n) return undefined;
  if (n - c < k) return 1;
  let prod = 1;
  for (let i = n - c + 1; i <= n; i++) prod *= 1 - k / i;
  return 1 - prod;
}

// Modified z-scores 0.6745·(x − median)/MAD (Iglewicz–Hoaglin, as hyperfine);
// falls back to the mean absolute deviation when MAD is 0.
// Parallel to the input: non-finite entries get NaN so z[i] always scores values[i].
export function madZScores(values: readonly number[]): number[] {
  const xs = finite(values);
  const m = median(xs);
  if (m === undefined) return values.map(() => Number.NaN);
  const score = (f: (x: number) => number) =>
    values.map((x) => (Number.isFinite(x) ? f(x) : Number.NaN));
  const mad = median(xs.map((x) => Math.abs(x - m)))!;
  if (mad === 0) {
    const meanAd = mean(xs.map((x) => Math.abs(x - m)))!;
    if (meanAd === 0) return score(() => 0);
    return score((x) => (x - m) / (1.253314 * meanAd));
  }
  return score((x) => (0.6745 * (x - m)) / mad);
}
