// drivah-style Markdown results: a bold headline, a 🟢/⚪/🔴 legend and `## emoji section` tables.
// Pure: every number comes in, one string goes out.
import { median } from "../core/stats.ts";
import type { Direction, Metric } from "./config.ts";
import { count, percent, type Outcome } from "./explain.ts";
import { relativeGain, type Medians } from "./compare.ts";
import type { Tally, TallyCell } from "./runner.ts";

const escapeCell = (s: string) => s.replaceAll("|", "\\|").replace(/\r?\n/g, " ");

export function mdTable(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]) => `| ${cells.map(escapeCell).join(" | ")} |`;
  return [line(header), `|${header.map(() => "---").join("|")}|`, ...rows.map(line)].join("\n");
}

const isTime = (name: string) => name === "wallMs" || name === "cpuMs" || /Ms$/.test(name);
const isBytes = (name: string) => name === "peakMemoryBytes" || /Bytes$/.test(name);

// Two significant figures under 10, whole numbers above: 4.5, 9, 28, 282.
function short(v: number): string {
  if (v >= 10) return count(Math.round(v));
  const r = Math.round(v * 10) / 10;
  return count(r);
}

export function formatValue(name: string, v: number): string {
  if (isTime(name)) {
    if (v < 1000) return `${short(v)} ms`;
    const s = v / 1000;
    return `${s < 10 ? (Math.round(s * 100) / 100).toString() : short(s)} s`;
  }
  if (isBytes(name)) {
    const mb = v / (1024 * 1024);
    if (mb >= 1) return `${short(mb)} MB`;
    return `${short(v / 1024)} KB`;
  }
  return v.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

const NOUN: Record<string, string> = {
  wallMs: "time",
  cpuMs: "CPU time",
  peakMemoryBytes: "memory",
};
const SECTION: Record<string, string> = {
  wallMs: "Time",
  cpuMs: "CPU time",
  peakMemoryBytes: "Memory",
};
const READING: Record<string, string> = {
  wallMs: "Wall time",
  cpuMs: "CPU time",
  peakMemoryBytes: "Peak memory",
};
export const readingLabel = (name: string) => READING[name] ?? name;

// 1 / (1 - saving): a 67% saving is 3x faster.
function factor(g: number): string | null {
  if (!(g > 0 && g < 1)) return null;
  const f = 1 / (1 - g);
  // "1x faster" says nothing; small savings show only the percentage.
  if (f < 1.05) return null;
  return f < 10 ? (Math.round(f * 10) / 10).toString() : count(Math.round(f));
}

function factorRange(lo: number, hi: number): string | null {
  const a = factor(lo);
  const b = factor(hi);
  if (a === null || b === null) return null;
  return a === b ? `${a}x` : `${a}–${b}x`;
}

function span(a: number, b: number): string {
  const [lo, hi] = [percent(Math.min(a, b)), percent(Math.max(a, b))];
  return lo === hi ? `${lo}%` : `${lo}–${hi}%`;
}

const signed = (x: number) => `${x < 0 ? "−" : ""}${percent(x)}`;

// A better/worse cell from a gain range (positive = yours better), lowest first.
function gainCell(
  lo: number,
  hi: number,
  metric: Metric,
  direction: Direction,
  first = true,
): string {
  const builtin = NOUN[metric];
  const better = lo > 0;
  const words =
    direction === "lower"
      ? better
        ? builtin
          ? "less"
          : "lower"
        : builtin
          ? "more"
          : "higher"
      : better
        ? builtin
          ? "more"
          : "higher"
        : builtin
          ? "less"
          : "lower";
  const amount = better ? span(lo, hi) : span(-hi, -lo);
  const noun = builtin && first ? ` ${builtin}` : "";
  const text = `**${amount} ${words}${noun}**`;
  if (!better) return `🔴 ${text}`;
  if (direction === "lower" && isTime(metric)) {
    const f = factorRange(lo, hi);
    if (f) return `🟢 ${text} (${f} faster)`;
  }
  return `🟢 ${text}`;
}

// The tested cell for one comparison.
export function outcomeCell(o: Outcome): string {
  const iv = o.interval;
  switch (o.category) {
    case "win":
    case "loss":
      return iv
        ? gainCell(iv.lower, iv.upper, o.metric, o.direction)
        : o.category === "win"
          ? "🟢 **better**"
          : "🔴 **worse**";
    case "even":
      return "⚪ about even";
    case "max-reached":
      return iv ? `❔ not sure (${signed(iv.lower)} to ${signed(iv.upper)}%)` : "❔ not sure";
    case "too-noisy":
    case "failed":
      return "❔ no answer";
  }
}

// An information-only cell from two medians.
export function medianCell(
  rival: string,
  theirs: number | undefined,
  mine: number | undefined,
  metric: Metric,
  direction: Direction,
  minEffect: number,
): string {
  if (theirs === undefined || mine === undefined) return "no reading";
  const g = relativeGain(theirs, mine, direction);
  const value = formatValue(metric, theirs);
  if (Math.abs(g) < minEffect) return `⚪ about even (${rival} ${value})`;
  return `${gainCell(g, g, metric, direction, false)} (${rival} ${value})`;
}

export function tallyCell(c: TallyCell | undefined): string {
  if (!c || c.runs === 0) return "–";
  const worked = c.runs - c.failed;
  const mark = c.failed === 0 ? "✅" : worked === 0 ? "❌" : "⚠️";
  return `${mark} ${count(worked)} of ${count(c.runs)}`;
}

// One number per candidate for a reading: the median of its per-item medians.
export function overall(medians: Medians, cand: string, reading: string): number | undefined {
  return median(
    Object.values(medians[cand] ?? {})
      .map((r) => r[reading])
      .filter((v): v is number => v !== undefined),
  );
}

export type RunDisplay = {
  candidates: string[];
  items: string[];
  metric: Metric;
  direction: Direction;
  outcomes: Outcome[];
  headline: string[];
  tally: Tally;
  showTally: boolean;
  medians: Medians;
  notes: string[];
};

const failedRuns = (t: Tally, name: string) =>
  Object.values(t[name] ?? {}).reduce(
    (s, c) => ({ runs: s.runs + c.runs, failed: s.failed + c.failed }),
    { runs: 0, failed: 0 },
  );

export function renderRun(d: RunDisplay): string {
  const yours = d.candidates[d.candidates.length - 1]!;
  const rivals = d.candidates.slice(0, -1);
  const parts: string[] = [`**${d.headline.join(" ")}**`];

  const wrong = rivals
    .map((r) => ({ r, mine: failedRuns(d.tally, yours), theirs: failedRuns(d.tally, r) }))
    .filter(({ mine, theirs }) => mine.failed > theirs.failed);
  for (const { r, mine, theirs } of wrong) {
    parts.push(
      `Fast but wrong? ${yours} failed ${count(mine.failed)} of ${count(mine.runs)} runs, ${r} ${count(theirs.failed)} of ${count(theirs.runs)}.`,
    );
  }

  parts.push(
    `🟢 = ${yours} better · ⚪ = about even · 🔴 = ${yours} worse · ❔ = not sure.` +
      (d.direction === "lower"
        ? ` "67% less" means ${yours} needs 33 where the other needs 100.`
        : ` "50% more" means ${yours} reaches 150 where the other reaches 100.`),
  );

  const header = ["Item", yours, ...rivals.map((r) => `vs ${r}`)];
  const rows: string[][] = [];
  const show = (v: number | undefined) =>
    v === undefined ? "no reading" : formatValue(d.metric, v);
  rows.push([
    "All items (tested)",
    show(overall(d.medians, yours, d.metric)),
    ...d.outcomes.map(outcomeCell),
  ]);
  const minEffect = d.outcomes[0]?.minEffect ?? 0;
  for (const item of d.items) {
    const mine = d.medians[yours]?.[item]?.[d.metric];
    rows.push([
      item,
      show(mine),
      ...rivals.map((r) =>
        medianCell(r, d.medians[r]?.[item]?.[d.metric], mine, d.metric, d.direction, minEffect),
      ),
    ]);
  }
  parts.push(
    `## ⚡ ${SECTION[d.metric] ?? d.metric}\n\n${mdTable(header, rows)}\n\n` +
      "Only the first row is a tested answer; the item rows compare medians and are information only.",
  );

  if (d.showTally) {
    const order = [...rivals, yours];
    const tallyRows = d.items.map((item) => [
      item,
      ...order.map((c) => tallyCell(d.tally[c]?.[item])),
    ]);
    tallyRows.push([
      "🏆 Score",
      ...order.map((c) => {
        const t = failedRuns(d.tally, c);
        return `${count(t.runs - t.failed)} of ${count(t.runs)}`;
      }),
    ]);
    parts.push(`## ✅ Runs that worked\n\n${mdTable(["Item", ...order], tallyRows)}`);
  }

  const readings = new Set<string>();
  for (const items of Object.values(d.medians)) {
    for (const r of Object.values(items)) for (const name of Object.keys(r)) readings.add(name);
  }
  readings.delete(d.metric);
  if (readings.size > 0) {
    const order = [...rivals, yours];
    const otherRows = [...readings].map((name) => [
      readingLabel(name),
      ...order.map((c) => {
        const v = overall(d.medians, c, name);
        return v === undefined ? "–" : formatValue(name, v);
      }),
    ]);
    parts.push(
      `## 📊 Other readings (information only)\n\n${mdTable(["Reading", ...order], otherRows)}`,
    );
  }

  if (d.notes.length > 0) parts.push(d.notes.join("\n"));
  return parts.join("\n\n");
}
