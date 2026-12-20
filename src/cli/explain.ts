// Turns a comparison outcome into plain sentences: no jargon, the range as percentages,
// and how many runs were used and re-done.
import type { Direction, Metric } from "./config.ts";

export type Category = "win" | "loss" | "even" | "max-reached" | "too-noisy" | "failed";
// unknown: good runs left out because the metric had no reading;
// tooSmall: good runs left out because the reading was 0, too small to measure;
// busyKept: good runs taken on a busy machine, kept once their re-runs ran out (only when > 0).
export type RunCounts = {
  used: number;
  max: number;
  redone: number;
  dropped: number;
  unknown: number;
  tooSmall: number;
  busyKept?: number;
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
  // text, when set, is the whole sentence (version checks word it themselves).
  failure?: { candidate: string; detail: string; stderrPath: string; text?: string };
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

const RESOURCE: Record<string, string> = {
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
  // A number the command reports itself: "B is 20% lower on actionMs than A".
  if (noun === undefined) {
    return {
      verb: "is",
      better: lower ? "lower" : "higher",
      worse: lower ? "higher" : "lower",
      noun: ` on ${o.metric}`,
      same: `score the same on ${o.metric}`,
    };
  }
  return {
    verb: "uses",
    better: lower ? "less" : "more",
    worse: lower ? "more" : "less",
    noun: ` ${noun}`,
    same: `use the same ${noun}`,
  };
}

export function headline(o: Outcome): string {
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
      if (f?.text) return f.text;
      return f
        ? `No answer: ${f.candidate} ${f.detail}. Its error output is in ${f.stderrPath}.`
        : "No answer: a candidate failed.";
    }
  }
}

// The sentences after the headline: own (pruned, where it stopped) and shared by every comparison
// of one run (re-done, skipped and left-out runs).
export function explainParts(o: Outcome): { own: string[]; shared: string[] } {
  const own: string[] = [];
  const shared: string[] = [];
  if (o.pruned) own.push(`Dropped early: ${o.candidate} was ${o.pruned}.`);
  const verdict = VERDICT_CATEGORIES.includes(o.category);
  if (verdict) own.push(`Stopped after ${count(o.runs.used)} of ${runs(o.runs.max)}.`);
  if (o.runs.redone > 0) shared.push(redoneText(o.runs.redone));
  if ((o.runs.busyKept ?? 0) > 0) shared.push(busyKeptText(o.runs.busyKept!));
  if (verdict && o.runs.dropped > 0) {
    shared.push(`${runs(o.runs.dropped)} skipped because the machine stayed busy.`);
  }
  shared.push(...leftOutText(o.runs, o.metric));
  return { own, shared };
}

export function explain(o: Outcome): string {
  const { own, shared } = explainParts(o);
  return [headline(o), ...own, ...shared].join(" ");
}

// Several comparisons of one run: each headline and stop, then the shared notes once.
export function explainAll(outcomes: readonly Outcome[]): string {
  const first = outcomes[0]!;
  // A shared failure or noisy machine reads the same for every rival; say it once.
  if (
    outcomes.every((o) => o.category === first.category && !VERDICT_CATEGORIES.includes(o.category))
  ) {
    return explain(first);
  }
  const parts: string[] = [];
  for (const o of outcomes) parts.push(headline(o), ...explainParts(o).own);
  parts.push(...explainParts(first).shared);
  return parts.join(" ");
}

const redoneText = (n: number) => `${runs(n)} re-done because the machine was busy.`;
const busyKeptText = (n: number) =>
  `${runs(n)} taken on a busy machine ${n === 1 ? "was" : "were"} kept because ${n === 1 ? "its" : "their"} re-runs ran out.`;

function leftOutText(counts: Pick<RunCounts, "unknown" | "tooSmall">, metric: Metric): string[] {
  const parts: string[] = [];
  const what = metric === "wallMs" ? "time" : (RESOURCE[metric] ?? metric);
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
  counts: Pick<RunCounts, "redone" | "unknown" | "tooSmall" | "busyKept">,
  metric: Metric,
): string {
  const parts = counts.redone > 0 ? [redoneText(counts.redone)] : [];
  if ((counts.busyKept ?? 0) > 0) parts.push(busyKeptText(counts.busyKept!));
  parts.push(...leftOutText(counts, metric));
  return parts.join(" ");
}
