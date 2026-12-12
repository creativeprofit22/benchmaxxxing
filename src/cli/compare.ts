// Yours (the last candidate) against every rival: the A/A noise check on the first candidate, then
// one seeded interleaved schedule over all candidates in batches of 10 slots. Each rival gets its own
// stopping rule at alpha / rivals; the run stops once every comparison has an answer, a candidate
// fails (onFailure "stop") or maxRuns is reached.
import { PRUNE_DEFAULTS, shouldPrune, type PruneOptions } from "../core/prune.ts";
import { seedFrom } from "../core/rng.ts";
import { decideStop, type StopResult } from "../core/sequential.ts";
import { median } from "../core/stats.ts";
import { compareAfterAA } from "../run/aa.ts";
import { BUILTIN_METRICS, metricReading, type SlotResult } from "../run/command.ts";
import type { LoadSource } from "../run/load.ts";
import { runSlots } from "../run/loop.ts";
import { buildSchedule } from "../run/schedule.ts";
import type { Config, Direction } from "./config.ts";
import type { Outcome, RunCounts } from "./explain.ts";
import type { RunContext } from "./run.ts";
import {
  createRunner,
  prepareRun,
  succeeded,
  teardownRun,
  type Failure,
  type Run,
  type Tally,
} from "./runner.ts";

export { commandFor, describeFailure, succeeded } from "./runner.ts";

export const BATCH_SLOTS = 10;
export const WARMUP_REPEATS = 1;

export type CompareOptions = {
  config: Config;
  seed: number;
  runSlot: RunContext["runSlot"];
  load?: LoadSource;
  sleep?: (ms: number) => Promise<unknown>;
  // Drops a clearly worse candidate early, item by item; only with 2 candidates and at least minTasks items.
  prune?: Pick<PruneOptions, "minTasks" | "pThreshold">;
};

// Candidate -> item -> reading name -> median over the good measured runs.
export type Medians = Record<string, Record<string, Record<string, number>>>;

export type CompareAllResult = {
  // One per rival, in config order; each has baseline = that rival and candidate = yours.
  outcomes: Outcome[];
  tally: Tally;
  medians: Medians;
  // First line of each candidate's version check output.
  versions: Record<string, string>;
  warnings: string[];
};

// Positive when B is better: the share of A's value that B saves (or adds, for "higher").
export function relativeGain(a: number, b: number, direction: Direction): number {
  return direction === "lower" ? (a - b) / a : (b - a) / a;
}

// Every built-in reading and every reported number of one good run.
function readingsOf(r: SlotResult): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of BUILTIN_METRICS) {
    const v = metricReading(r, m);
    if (typeof v === "number") out[m] = v;
  }
  for (const [name, v] of Object.entries(r.reported ?? {})) {
    if (Number.isFinite(v) && v > 0) out[name] = v;
  }
  return out;
}

export async function compareAll(opts: CompareOptions): Promise<CompareAllResult> {
  const { config, seed } = opts;
  const cands = config.candidates;
  const yours = cands[cands.length - 1]!;
  const rivals = cands.slice(0, -1);
  const first = cands[0];
  const loop = {
    load: opts.load,
    sleep: opts.sleep,
    checkDuring: config.busyCheck !== "before",
  };
  const runner = createRunner(config, opts.runSlot);
  const byName = new Map(cands.map((c) => [c.name, c]));
  const warnings: string[] = [];

  const outcome = (
    rival: string,
    category: Outcome["category"],
    extra: Partial<Outcome> & Pick<Outcome, "runs">,
  ): Outcome => ({
    category,
    baseline: rival,
    candidate: yours.name,
    direction: config.direction,
    metric: config.metric,
    interval: null,
    minEffect: config.minEffect,
    ...extra,
  });
  const allFailed = (runs: RunCounts, failure: Failure) =>
    rivals.map((r) => outcome(r.name, "failed", { runs, failure }));
  const noRuns = (): RunCounts => ({
    used: 0,
    max: config.maxRuns,
    redone: 0,
    dropped: 0,
    unknown: 0,
    tooSmall: 0,
  });

  const readings = new Map<string, Map<string, Map<string, number[]>>>();
  const result = (outcomes: Outcome[], versions: Record<string, string>): CompareAllResult => {
    const medians: Medians = {};
    for (const [cand, items] of readings) {
      for (const [item, byReading] of items) {
        for (const [name, xs] of byReading) {
          const m = median(xs);
          if (m !== undefined) ((medians[cand] ??= {})[item] ??= {})[name] = m;
        }
      }
    }
    return { outcomes, tally: runner.tally, medians, versions, warnings };
  };

  const measure = async (noise: number): Promise<Outcome[]> => {
    const failedNow = runner.failure();
    if (failedNow) return allFailed(noRuns(), failedNow);
    const minEffect = Math.max(config.minEffect, noise);
    const alpha = config.alpha / rivals.length;
    const slots = buildSchedule({
      candidates: cands.map((c) => c.name),
      items: config.items,
      repeats: Math.ceil(config.maxRuns / config.items.length),
      warmupRepeats: WARMUP_REPEATS,
      seed,
    });
    // Same repeat and item on every side make a pair; key -> candidate -> value.
    const cells = new Map<string, Map<string, number>>();
    const comps = rivals.map((r) => ({
      rival: r.name,
      diffs: [] as number[],
      paired: new Set<string>(),
      stop: undefined as StopResult | undefined,
      decided: false,
    }));
    let pruned: string | undefined;
    const minTasks = opts.prune?.minTasks ?? PRUNE_DEFAULTS.minTasks;
    const pruning =
      opts.prune !== undefined && cands.length === 2 && config.items.length >= minTasks;
    // Each item's readings on both sides, for the prune check (2 candidates only).
    const perItem = new Map<string, { a: number[]; b: number[] }>();
    let redone = 0;
    let dropped = 0;
    let unknown = 0;
    let tooSmall = 0;
    const hooks = runner.hooks((slot) => byName.get(slot.candidate)!);
    for (let i = 0; i < slots.length; i += BATCH_SLOTS) {
      const out = await runSlots<Run>({
        ...loop,
        slots: slots.slice(i, i + BATCH_SLOTS),
        runOne: (slot) => runner.run(byName.get(slot.candidate)!, slot.item, ""),
        onKept: (kept) => runner.keep(kept.slot.candidate, kept, true),
        ...hooks,
      });
      redone += out.disturbed.filter((d) => d.requeued).length;
      dropped += out.dropped.length;
      if (runner.failure()) break;
      for (const { slot, result } of out.results) {
        if (slot.phase !== "measure" || !succeeded(result)) continue;
        const items = readings.get(slot.candidate) ?? new Map<string, Map<string, number[]>>();
        readings.set(slot.candidate, items);
        const byReading = items.get(slot.item) ?? new Map<string, number[]>();
        items.set(slot.item, byReading);
        for (const [name, v] of Object.entries(readingsOf(result))) {
          byReading.set(name, [...(byReading.get(name) ?? []), v]);
        }
        const value = metricReading(result, config.metric);
        // Missing values (no memory reading, say) and zeros (a ratio can't use them) stay out of
        // the statistics and are counted apart.
        if (value === "missing") {
          unknown++;
          continue;
        }
        if (value === "too-small") {
          tooSmall++;
          continue;
        }
        const key = `${slot.repeat}\u0000${slot.item}`;
        const cell = cells.get(key) ?? new Map<string, number>();
        cells.set(key, cell);
        cell.set(slot.candidate, value);
        if (pruning) {
          const seen = perItem.get(slot.item) ?? { a: [], b: [] };
          (slot.candidate === first.name ? seen.a : seen.b).push(value);
          perItem.set(slot.item, seen);
        }
        const mine = cell.get(yours.name);
        if (mine === undefined) continue;
        for (const comp of comps) {
          // A decided comparison keeps the runs its answer came from.
          if (comp.decided) continue;
          const theirs = cell.get(comp.rival);
          if (theirs === undefined || comp.paired.has(key)) continue;
          comp.paired.add(key);
          comp.diffs.push(relativeGain(theirs, mine, config.direction));
        }
      }
      let open = 0;
      for (const comp of comps) {
        if (comp.decided) continue;
        if (comp.diffs.length > 0) {
          comp.stop = decideStop(comp.diffs.slice(0, config.maxRuns), {
            minEffect,
            maxRuns: config.maxRuns,
            alpha,
          });
          if (comp.stop.decision !== "continue") comp.decided = true;
        }
        if (!comp.decided) open++;
      }
      if (open === 0) break;
      if (pruning) {
        // shouldPrune treats higher as better, so "lower" readings are negated.
        const sign = config.direction === "lower" ? -1 : 1;
        const avg = (xs: number[]) => (sign * xs.reduce((s, x) => s + x, 0)) / xs.length;
        const cand: Record<string, number> = {};
        const best: Record<string, number> = {};
        for (const [item, { a, b }] of perItem) {
          if (a.length === 0 || b.length === 0) continue;
          best[item] = avg(a);
          cand[item] = avg(b);
        }
        const p = shouldPrune(
          Object.fromEntries(
            Object.keys(cand).map((k) => [k, { candidate: cand[k]!, best: best[k]! }]),
          ),
          { minTasks, pThreshold: opts.prune?.pThreshold, totalTasks: config.items.length },
        );
        if (p.prune) {
          pruned = p.reason;
          break;
        }
      }
    }
    const shared = { max: config.maxRuns, redone, dropped, unknown, tooSmall };
    const failure = runner.failure();
    if (failure) {
      return comps.map((c) =>
        outcome(c.rival, "failed", {
          runs: { used: Math.min(c.diffs.length, config.maxRuns), ...shared },
          failure,
        }),
      );
    }
    return comps.map((c) => {
      const runs = { used: Math.min(c.diffs.length, config.maxRuns), ...shared };
      const stop = c.stop;
      const interval =
        stop?.lower !== undefined && stop.upper !== undefined
          ? { lower: stop.lower, upper: stop.upper }
          : null;
      if (pruned !== undefined)
        return outcome(c.rival, "loss", { interval, minEffect, runs, pruned });
      // Running out of schedule (dropped slots leave pairs unfinished) also counts as max-reached.
      const category = !stop || stop.decision === "continue" ? "max-reached" : stop.decision;
      return outcome(c.rival, category, { interval, minEffect, runs });
    });
  };

  const prepared = await prepareRun(config, opts.runSlot);
  try {
    if (!prepared.ok) return result(allFailed(noRuns(), prepared.failure), prepared.versions);
    if (config.aaRepeats === 0) return result(await measure(0), prepared.versions);
    const aaHooks = runner.hooks(() => first);
    const aa = await compareAfterAA<Outcome[], Run>({
      ...loop,
      baseline: first.name,
      items: config.items,
      repeats: config.aaRepeats,
      warmupRepeats: WARMUP_REPEATS,
      seed: seedFrom(`${seed}:aa`),
      metric: config.metric,
      runOne: (slot) => runner.run(first, slot.item, "aa-"),
      onKept: (kept) => runner.keep(first.name, kept, false),
      ...aaHooks,
      compare: measure,
    });
    const aaRedone = aa.disturbed - aa.dropped;
    if (aa.ok) {
      return result(
        aa.result.map((r) => ({
          ...r,
          runs: {
            ...r.runs,
            redone: r.runs.redone + aaRedone,
            dropped: r.runs.dropped + aa.dropped,
            unknown: r.runs.unknown + aa.unknown,
            tooSmall: r.runs.tooSmall + aa.tooSmall,
          },
        })),
        prepared.versions,
      );
    }
    const runs = {
      ...noRuns(),
      redone: aaRedone,
      dropped: aa.dropped,
      unknown: aa.unknown,
      tooSmall: aa.tooSmall,
    };
    const failure = runner.failure();
    return result(
      failure
        ? allFailed(runs, failure)
        : rivals.map((r) => outcome(r.name, "too-noisy", { runs })),
      prepared.versions,
    );
  } finally {
    const warning = await teardownRun(config, opts.runSlot);
    if (warning) warnings.push(warning);
  }
}

// The two-candidate comparison bench loop uses: the first candidate is the baseline.
export async function compare(opts: CompareOptions): Promise<Outcome> {
  const r = await compareAll(opts);
  return r.outcomes[0]!;
}
