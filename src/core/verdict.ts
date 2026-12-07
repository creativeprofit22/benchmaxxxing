// Verdicts on an oriented interval, split criterion-style into significant vs within noise.
// Any failure or missing data is "unknown", never a win (unlike pyperf, which calls a failed check significant).
import type { Scale } from "./stats.ts";

// Default noise threshold when no A/A run is available (criterion.rs uses 1 %).
export const DEFAULT_NOISE = 0.01;

export type Change = "better" | "worse" | "within-noise" | "unknown";

export type OrientedCi = {
  point?: number | undefined;
  lower?: number | undefined;
  upper?: number | undefined;
  scale?: Scale | undefined;
  error?: string | undefined;
};

const isNumber = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

const validScale = (scale: unknown): boolean =>
  scale === undefined || scale === "ratio" || scale === "difference";

// Nudge past float rounding so the A/A interval fed back into classifyChange stays inside its band.
function coverUp(upper: number): number {
  let up = upper - 1;
  for (let i = 0; i < 4 && 1 + up < upper; i++) up = nudge(up);
  return up;
}

function coverDown(lower: number): number {
  let down = 1 / lower - 1;
  for (let i = 0; i < 4 && 1 / (1 + down) > lower; i++) down = nudge(down);
  return down;
}

// Smallest step that still moves 1 + x.
const nudge = (x: number): number => 1 + x + (1 + x) * Number.EPSILON - 1;

// A/A (same-vs-same) check: passes when the interval contains "no difference"; the noise is its reach either way.
export function noiseFromAA(ci: OrientedCi | undefined): {
  passed: boolean;
  noise: number | undefined;
  reason: string;
} {
  const none = { passed: false, noise: undefined, reason: "A/A run produced no interval" };
  try {
    if (!ci || ci.error !== undefined || !validScale(ci.scale)) return none;
    const { lower, upper } = ci;
    if (!isNumber(lower) || !isNumber(upper) || lower > upper) return none;
    const ratio = ci.scale !== "difference";
    if (ratio && lower <= 0) return none;
    const neutral = ratio ? 1 : 0;
    const passed = lower <= neutral && upper >= neutral;
    // Ratio downside in multiplicative units, matching classifyChange's 1 / (1 + noise) low band.
    const noise = ratio ? Math.max(coverUp(upper), coverDown(lower)) : Math.max(upper, -lower);
    return {
      passed,
      noise,
      reason: passed
        ? "same-vs-same interval contains no difference"
        : "same-vs-same interval excludes no difference: the setup is not stable enough to compare",
    };
  } catch {
    return none;
  }
}

// Inside the noise band → within-noise; clear of "no difference" → better/worse; otherwise too wide to tell.
export function classifyChange(
  ci: OrientedCi | undefined,
  options: { noise?: number | undefined } = {},
): Change {
  try {
    const noise = options.noise ?? DEFAULT_NOISE;
    if (!ci || ci.error !== undefined || !validScale(ci.scale)) return "unknown";
    if (!isNumber(noise) || noise < 0) return "unknown";
    const { lower, upper } = ci;
    if (!isNumber(lower) || !isNumber(upper) || lower > upper) return "unknown";
    const ratio = ci.scale !== "difference";
    if (ratio && lower <= 0) return "unknown";
    const neutral = ratio ? 1 : 0;
    const lowBand = ratio ? 1 / (1 + noise) : -noise;
    const highBand = ratio ? 1 + noise : noise;
    if (lower >= lowBand && upper <= highBand) return "within-noise";
    if (lower > neutral) return "better";
    if (upper < neutral) return "worse";
    return "unknown";
  } catch {
    return "unknown";
  }
}
