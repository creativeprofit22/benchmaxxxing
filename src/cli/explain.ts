// Turns a comparison outcome into plain sentences: no jargon, the range as percentages,
// and how many runs were used and re-done.
import type { Direction, Metric } from "./config.ts";

export type Category = "win" | "loss" | "even" | "max-reached" | "too-noisy" | "failed";
// unknown: good runs left out because the metric had no reading;
// tooSmall: good runs left out because the reading was 0, too small to measure.
export type RunCounts = {
  used: number;
  max: number;
  redone: number;
  dropped: number;
  unknown: number;
  tooSmall: number;
};

export type Outcome = {
  category: Category;
  baseline: string;
  candidate: string;
  direction: Direction;
  metric: Metric;
  // Relative difference per run, positive when the candidate is better (0.2 = 20%).
  interval: { lower: number; upper: number } | null;
  // The smallest difference that matters, after raising it to the A/A noise.
  minEffect: number;
  runs: RunCounts;
  failure?: { candidate: string; detail: string; stderrPath: string };
  // Set when the candidate was dropped early as clearly worse, item by item.
  pruned?: string;
};

export const VERDICT_CATEGORIES: readonly Category[] = ["win", "loss", "even", "max-reached"];

export const count = (n: number): string => n.toLocaleString("en-US");
const runs = (n: number): string => `${count(n)} run${n === 1 ? "" : "s"}`;

// 0.183 -> "18", 0.0349 -> "3.5": whole numbers from 10%, one decimal below.
export function percent(fraction: number): string {
  const v = Math.abs(fraction) * 100;
  return count(v >= 10 ? Math.round(v) : Math.round(v * 10) / 10);
}

function range(a: number, b: number): string {
  const [lo, hi] = [percent(Math.min(a, b)), percent(Math.max(a, b))];
  return lo === hi ? `about ${lo}%` : `${lo}–${hi}%`;
}

const RESOURCE: Record<Exclude<Metric, "wallMs">, string> = {
  cpuMs: "CPU time",
  peakMemoryBytes: "memory",
};

// Wall time reads "B is 20% faster"; CPU time and memory read "B uses 20% less memory".
function terms(o: Outcome) {
  const lower = o.direction === "lower";
  if (o.metric === "wallMs") {
    return {
      verb: "is",
      better: lower ? "faster" : "higher",
      worse: lower ? "slower" : "lower",
      noun: "",
      same: lower ? "are the same speed" : "are the same",
    };
  }
  const noun = RESOURCE[o.metric];
  return {
    verb: "uses",
    better: lower ? "less" : "more",
    worse: lower ? "more" : "less",
    noun: ` ${noun}`,
    same: `use the same ${noun}`,
  };
}

function headline(o: Outcome): string {
  const A = o.baseline;
  const B = o.candidate;
  const { verb, better, worse, noun, same } = terms(o);
  const iv = o.interval;
  switch (o.category) {
    case "win":
      return iv
        ? `${B} ${verb} ${range(iv.lower, iv.upper)} ${better}${noun} than ${A} (sure).`
        : `${B} ${verb} ${better}${noun} than ${A} (sure).`;
    case "loss":
      return iv
        ? `${B} ${verb} ${range(-iv.upper, -iv.lower)} ${worse}${noun} than ${A} (sure).`
        : `${B} ${verb} ${worse}${noun} than ${A} (sure).`;
    case "even":
      return `${B} and ${A} ${same}: any difference is under ${percent(o.minEffect)}% (sure).`;
    case "max-reached": {
      if (!iv) return `No clear answer: too few good runs to compare ${B} with ${A}.`;
      const side = (x: number) => `${percent(x)}% ${x < 0 ? worse : better}`;
      return `No clear answer: ${B} ${verb} between ${side(iv.lower)} and ${side(iv.upper)}${noun} than ${A} (not sure).`;
    }
    case "too-noisy":
      return o.runs.dropped > 0
        ? `No answer: the machine stayed busy, so ${runs(o.runs.dropped)} had to be skipped. Close heavy programs and try again.`
        : `No answer: the machine is too noisy, because ${A} run against itself already looked different. Close heavy programs and try again.`;
    case "failed": {
      const f = o.failure;
      return f
        ? `No answer: ${f.candidate} ${f.detail}. Its error output is in ${f.stderrPath}.`
        : "No answer: a candidate failed.";
    }
  }
}

export function explain(o: Outcome): string {
  const parts = [headline(o)];
  if (o.pruned) parts.push(`Dropped early: ${o.candidate} was ${o.pruned}.`);
  const verdict = VERDICT_CATEGORIES.includes(o.category);
  if (verdict) parts.push(`Stopped after ${count(o.runs.used)} of ${runs(o.runs.max)}.`);
  if (o.runs.redone > 0) parts.push(redoneText(o.runs.redone));
  if (verdict && o.runs.dropped > 0) {
    parts.push(`${runs(o.runs.dropped)} skipped because the machine stayed busy.`);
  }
  parts.push(...leftOutText(o.runs, o.metric));
  return parts.join(" ");
}

const redoneText = (n: number) => `${runs(n)} re-done because the machine was busy.`;

function leftOutText(counts: Pick<RunCounts, "unknown" | "tooSmall">, metric: Metric): string[] {
  const parts: string[] = [];
  const what = metric === "wallMs" ? "time" : RESOURCE[metric];
  if (counts.unknown > 0) {
    const were = counts.unknown === 1 ? "was" : "were";
    parts.push(`${runs(counts.unknown)} had no ${what} reading and ${were} left out.`);
  }
  if (counts.tooSmall > 0) {
    const were = counts.tooSmall === 1 ? "was" : "were";
    parts.push(`${runs(counts.tooSmall)} used too little ${what} to measure and ${were} left out.`);
  }
  return parts;
}

// Re-done and left-out runs in the same words bench run uses; "" when there are none.
export function runNotes(
  counts: Pick<RunCounts, "redone" | "unknown" | "tooSmall">,
  metric: Metric,
): string {
  const parts = counts.redone > 0 ? [redoneText(counts.redone)] : [];
  parts.push(...leftOutText(counts, metric));
  return parts.join(" ");
}
