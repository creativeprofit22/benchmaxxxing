// `bench plan`: a short pilot measures how much the paired A-vs-B differences vary and suggests the
// maxRuns bench run's stopping rule needs for the config's minEffect. It never writes the config
// or the history.
import { pooledCv, sequentialDetectable, sequentialRunsFor } from "../core/plan.ts";
import { seedFrom } from "../core/rng.ts";
import { SEQUENTIAL_DEFAULTS } from "../core/sequential.ts";
import { stddev } from "../core/stats.ts";
import { checkNoise } from "../run/aa.ts";
import {
  metricReading,
  runSlot as realRunSlot,
  type RunSlotOptions,
  type SlotResult,
} from "../run/command.ts";
import type { LearnedStore } from "../run/learned.ts";
import type { LoadSource } from "../run/load.ts";
import { runSlots } from "../run/loop.ts";
import { withRun } from "../run/retention.ts";
import { buildSchedule, type Slot } from "../run/schedule.ts";
import { adaptive } from "./adapt.ts";
import { relativeGain, WARMUP_REPEATS } from "./compare.ts";
import type { Config } from "./config.ts";
import { count, percent, runNotes } from "./explain.ts";
import { createRunner, prepareRun, succeeded, teardownRun } from "./runner.ts";
import { mdTable } from "./table.ts";
import { logCleanup, newRunId } from "./run.ts";

export const PILOT_RUNS = 30;
// The config's own floor for maxRuns.
const MIN_MAX_RUNS = 10;

type SlotFn = (opts: Omit<RunSlotOptions, "runId" | "root">) => Promise<SlotResult>;

export type PilotOptions = {
  config: Config;
  seed: number;
  // Measured runs per candidate; rounded up to whole repeats over the items.
  runs: number;
  runSlot: SlotFn;
  load?: LoadSource;
  sleep?: (ms: number) => Promise<unknown>;
  // Machine memory (busy line, time limits, busy check); none means starting blind.
  learned?: LearnedStore;
};

export type PilotData = {
  // Candidate name -> item -> metric values of the good measured runs.
  values: Record<string, Record<string, number[]>>;
  // Paired relative differences of yours (last) against the first candidate, as bench run computes them.
  diffs: number[];
  // Every rival's paired differences against yours; with 2 candidates only the first rival's.
  pairs?: Record<string, number[]>;
  // onFailure "count": candidate -> measured runs and failed runs (left out of the spread).
  failed?: Record<string, { runs: number; failed: number }>;
  // Same-vs-same noise from the A/A check; 0 when aaRepeats is 0.
  noise: number;
  redone: number;
  unknown: number;
  tooSmall: number;
  // Good runs taken on a busy machine, kept once their re-runs ran out.
  busyKept?: number;
  // Plain sentences, such as candidates checked for a busy machine only before their runs.
  notes?: string[];
};

export type Pilot = (
  | ({ kind: "ok" } & PilotData)
  | { kind: "too-noisy"; reason: string }
  | { kind: "failed"; candidate: string; detail: string; stderrPath: string; text?: string }
) & { warnings?: string[] };

const dropped = (n: number) => `${n} run(s) dropped because the machine stayed busy`;

// Measured runs per candidate: whole rounds over the items, and at least 2 per item
// because spread is measured within one item.
export const pilotSize = (runs: number, items: number): number =>
  Math.max(2, Math.ceil(runs / items)) * items;

export async function runPilot(opts: PilotOptions): Promise<Pilot> {
  const { config, seed } = opts;
  const cands = config.candidates;
  const A = cands[0];
  const yours = cands[cands.length - 1]!;
  const rivals = cands.slice(0, -1);
  const ad = adaptive({ config, load: opts.load, sleep: opts.sleep, learned: opts.learned });
  const runner = createRunner(config, opts.runSlot, { remembered: ad.remembered });
  const failed = (): Extract<Pilot, { kind: "failed" }> | undefined => {
    const f = runner.failure();
    return f ? { kind: "failed", ...f } : undefined;
  };

  const prepared = await prepareRun(config, opts.runSlot);
  let pilot: Pilot;
  let warning: string | null = null;
  try {
    pilot = await measure();
  } finally {
    warning = await teardownRun(config, opts.runSlot);
  }
  return warning ? { ...pilot, warnings: [warning] } : pilot;

  async function measure(): Promise<Pilot> {
    if (!prepared.ok) return { kind: "failed", ...prepared.failure };
    let noise = 0;
    let redone = 0;
    let unknown = 0;
    let tooSmall = 0;
    let busyKept = 0;
    await ad.start();
    if (config.aaRepeats > 0) {
      const aa = await checkNoise({
        ...ad.loop(() => A, runner),
        baseline: A.name,
        items: config.items,
        repeats: config.aaRepeats,
        warmupRepeats: WARMUP_REPEATS,
        seed: seedFrom(`${seed}:aa`),
        metric: config.metric,
        runOne: (slot) => runner.run(A, slot.item, "aa-"),
        onKept: (kept) => {
          runner.keep(A.name, kept, false);
          ad.kept(A, kept);
        },
        ...runner.hooks(() => A),
      });
      ad.learned.flush();
      if (failed()) return failed()!;
      if (!aa.ok) return { kind: "too-noisy", reason: aa.reason };
      noise = aa.noise;
      redone += aa.disturbed - aa.dropped - aa.busyKept;
      busyKept += aa.busyKept;
      unknown += aa.unknown;
      tooSmall += aa.tooSmall;
    }

    const byName = new Map(cands.map((c) => [c.name, c]));
    const who = (slot: Slot) => byName.get(slot.candidate)!;
    const out = await runSlots({
      ...ad.loop(who, runner),
      slots: buildSchedule({
        candidates: cands.map((c) => c.name),
        items: config.items,
        repeats: pilotSize(opts.runs, config.items.length) / config.items.length,
        warmupRepeats: WARMUP_REPEATS,
        seed,
      }),
      runOne: (slot) => runner.run(who(slot), slot.item, ""),
      onKept: (kept) => {
        runner.keep(kept.slot.candidate, kept, true);
        ad.kept(who(kept.slot), kept);
      },
      ...runner.hooks(who),
    });
    ad.learned.flush();
    if (failed()) return failed()!;
    if (out.dropped.length > 0) return { kind: "too-noisy", reason: dropped(out.dropped.length) };
    redone += out.disturbed.filter((d) => d.requeued).length;
    busyKept += out.busyKept;

    const values: PilotData["values"] = Object.fromEntries(cands.map((c) => [c.name, {}]));
    const cells = new Map<string, Map<string, number>>();
    for (const { slot, result } of out.results) {
      if (slot.phase !== "measure" || !succeeded(result)) continue;
      const value = metricReading(result, config.metric);
      if (value === "missing") unknown++;
      else if (value === "too-small") tooSmall++;
      else {
        (values[slot.candidate]![slot.item] ??= []).push(value);
        const key = `${slot.repeat}\u0000${slot.item}`;
        const cell = cells.get(key) ?? new Map<string, number>();
        cells.set(key, cell);
        cell.set(slot.candidate, value);
      }
    }
    const pairs: Record<string, number[]> = Object.fromEntries(rivals.map((r) => [r.name, []]));
    for (const cell of cells.values()) {
      const mine = cell.get(yours.name);
      if (mine === undefined) continue;
      for (const r of rivals) {
        const theirs = cell.get(r.name);
        if (theirs !== undefined) pairs[r.name]!.push(relativeGain(theirs, mine, config.direction));
      }
    }
    const data: PilotData = {
      values,
      diffs: pairs[A.name]!,
      noise,
      redone,
      unknown,
      tooSmall,
    };
    if (busyKept > 0) data.busyKept = busyKept;
    const notes = ad.notes();
    if (notes.length > 0) data.notes = notes;
    if (rivals.length > 1) data.pairs = pairs;
    if (config.onFailure === "count") {
      data.failed = Object.fromEntries(
        cands.map((c) => {
          const cellsOf = Object.values(runner.tally[c.name] ?? {});
          return [
            c.name,
            {
              runs: cellsOf.reduce((s, x) => s + x.runs, 0),
              failed: cellsOf.reduce((s, x) => s + x.failed, 0),
            },
          ];
        }),
      );
    }
    return { kind: "ok", ...data };
  }
}

const runsText = (n: number) => `${count(n)} run${n === 1 ? "" : "s"}`;

// Pure: turns pilot data into plain-words advice and a spread table; ok is false when no spread
// could be measured. Sizing follows bench run's stopping rule (decideStop's confidence sequence on
// paired differences), at alpha split over the rivals as bench run does.
export function advise(pilot: PilotData, config: Config): { ok: boolean; text: string } {
  const { tuning } = SEQUENTIAL_DEFAULTS;
  const names = config.candidates.map((c) => c.name);
  const yours = names[names.length - 1]!;
  const rivals = names.slice(0, -1);
  const alpha = config.alpha / rivals.length;
  const target = Math.max(config.minEffect, pilot.noise);
  const sizes = names.map((name) =>
    Object.values(pilot.values[name] ?? {}).reduce((s, xs) => s + xs.length, 0),
  );
  const listed = sizes.map((n, i) => `${runsText(n)} of ${names[i]}`);
  const lines = [
    `Pilot: ${listed.length === 2 ? listed.join(" and ") : `${listed.slice(0, -1).join(", ")} and ${listed.at(-1)}`}. ` +
      `Spread is how much runs vary, as a share of their average.`,
  ];
  const notes = runNotes(pilot, config.metric);
  if (notes) lines.push(notes);
  lines.push(...(pilot.notes ?? []));
  if (pilot.failed) {
    const bad = names.filter((n) => (pilot.failed![n]?.failed ?? 0) > 0);
    if (bad.length > 0) {
      lines.push(
        `Failed runs, left out of the spread: ${bad
          .map((n) => `${n} ${count(pilot.failed![n]!.failed)} of ${count(pilot.failed![n]!.runs)}`)
          .join(", ")}.`,
      );
    }
  }
  if (pilot.noise > config.minEffect) {
    lines.push(
      `The same-vs-same check measured ${percent(pilot.noise)}% noise, more than minEffect ` +
        `(${percent(config.minEffect)}%), so the advice aims at ${percent(target)}%, the size bench run will use.`,
    );
  }

  const header = [
    "What",
    "Spread",
    "Pairs",
    `Runs to see ${percent(target)}%`,
    `Smallest difference at maxRuns ${count(config.maxRuns)}`,
  ];
  const rows: string[][] = names.map((name) => {
    const cv = pooledCv(pilot.values[name] ?? {});
    return [name, cv === undefined ? "unknown" : `${percent(cv)}%`, "", "", ""];
  });
  let ok = true;
  let largest: { rival: string; runs: number; sd: number } | undefined;
  for (const rival of rivals) {
    const diffs = pilot.pairs?.[rival] ?? (rival === rivals[0] ? pilot.diffs : []);
    const sd = stddev(diffs);
    if (sd === undefined || !Number.isFinite(sd)) {
      ok = false;
      rows.push([`${yours} vs ${rival}`, "unknown", count(diffs.length), "", ""]);
      continue;
    }
    const runs = target === 0 ? undefined : sequentialRunsFor(sd, target, alpha, tuning);
    rows.push([
      `${yours} vs ${rival}`,
      `${percent(sd)}%`,
      count(diffs.length),
      runs === undefined ? "–" : count(runs),
      `${percent(sequentialDetectable(sd, config.maxRuns, alpha, tuning))}%`,
    ]);
    if (runs !== undefined && (!largest || runs > largest.runs)) largest = { rival, runs, sd };
  }
  lines.push(
    mdTable(header, rows),
    `The "vs" rows are what bench run decides on: how much the run-by-run difference varies.`,
  );
  if (!ok) {
    lines.push(
      "No run count suggested: check that every candidate runs and produces the metric " +
        "(fewer than 2 runs were measured on both sides of a comparison).",
    );
    return { ok: false, text: lines.join("\n") };
  }
  if (target === 0 || largest === undefined) {
    lines.push(
      "minEffect is 0, so no run count is ever enough to rule out every difference; " +
        "set minEffect to the smallest difference you care about to get a suggestion.",
    );
    return { ok: true, text: lines.join("\n") };
  }
  const suggested = Math.max(MIN_MAX_RUNS, largest.runs);
  lines.push(
    `Put this in your config: "maxRuns": ${suggested}`,
    `Why: bench run judges the paired difference between ${yours} and ${largest.rival}, which varies by ` +
      `${percent(largest.sd)}%; its stopping rule needs about ${runsText(largest.runs)} to narrow the range to ` +
      `±${percent(target)}%${rivals.length > 1 ? `, the most of the ${count(rivals.length)} comparisons` : ""}. ` +
      `This is an upper estimate when the true difference is near zero or clear-cut: ` +
      `bench run stops as soon as the answer is clear, usually sooner. A true difference close to ` +
      `half of ${percent(target)}% can still reach the limit.`,
  );
  return { ok: true, text: lines.join("\n") };
}

export function explainPilot(pilot: Pilot, config: Config): { ok: boolean; text: string } {
  const advice = explainOutcome(pilot, config);
  const warnings = pilot.warnings ?? [];
  return warnings.length ? { ok: advice.ok, text: [advice.text, ...warnings].join("\n") } : advice;
}

function explainOutcome(pilot: Pilot, config: Config): { ok: boolean; text: string } {
  if (pilot.kind === "too-noisy") {
    return {
      ok: false,
      text: `Can't plan: the machine is too noisy (${pilot.reason}). Close heavy programs and try again.`,
    };
  }
  if (pilot.kind === "failed") {
    return {
      ok: false,
      text: pilot.text
        ? pilot.text.replace(/^No answer: /, "Can't plan: ")
        : `Can't plan: ${pilot.candidate} ${pilot.detail}. Its error output is in ${pilot.stderrPath}.`,
    };
  }
  return advise(pilot, config);
}

export type ExecutePlanOptions = Omit<PilotOptions, "runSlot"> & {
  root?: string;
  runId?: string;
  now?: () => number;
  log?: (message: string) => void;
  slotRunner?: (opts: RunSlotOptions) => Promise<SlotResult>;
};

// Slot output goes to .gg/runs/<runId>/ and is cleaned up like bench run's; nothing is saved.
export async function executePlan(
  opts: ExecutePlanOptions,
): Promise<{ ok: boolean; text: string }> {
  const root = opts.root ?? process.cwd();
  const now = opts.now ?? Date.now;
  const runId = opts.runId ?? newRunId(now());
  const slotRunner = opts.slotRunner ?? realRunSlot;
  const result = await withRun<{ ok: boolean; text: string }>(
    { root, runId, now, saveSummary: () => {} },
    async () => {
      const pilot = await runPilot({
        ...opts,
        runSlot: (slot) => slotRunner({ ...slot, runId, root }),
      });
      const advice = explainPilot(pilot, opts.config);
      return { status: advice.ok ? "passed" : "failed", summary: advice };
    },
  );
  logCleanup(result.cleanup, opts.log ?? ((message) => console.error(message)));
  return result.summary;
}
