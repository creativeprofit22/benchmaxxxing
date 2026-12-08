// One A-vs-B comparison: the A/A noise check on A, then the seeded schedule in batches of
// 10 slots, stopping as soon as decideStop has an answer or a candidate fails.
import { PRUNE_DEFAULTS, shouldPrune, type PruneOptions } from "../core/prune.ts";
import { seedFrom } from "../core/rng.ts";
import { decideStop, type StopResult } from "../core/sequential.ts";
import { compareAfterAA } from "../run/aa.ts";
import { metricReading, slotTimeoutMs, type SlotResult } from "../run/command.ts";
import type { LoadSource } from "../run/load.ts";
import { runSlots, type KeptResult, type SlotRun } from "../run/loop.ts";
import { buildSchedule } from "../run/schedule.ts";
import type { Candidate, Config, Direction } from "./config.ts";
import type { Outcome } from "./explain.ts";
import type { RunContext } from "./run.ts";

export const BATCH_SLOTS = 10;
export const WARMUP_REPEATS = 1;

export type CompareOptions = {
  config: Config;
  seed: number;
  runSlot: RunContext["runSlot"];
  load?: LoadSource;
  sleep?: (ms: number) => Promise<unknown>;
  // Drops a clearly worse candidate early, item by item; only with at least minTasks items.
  prune?: Pick<PruneOptions, "minTasks" | "pThreshold">;
};

export const succeeded = (r: SlotResult): boolean =>
  r.exitCode === 0 && !r.timedOut && r.signal === null && Number.isFinite(r.wallMs);

export function describeFailure(r: SlotResult, timeoutMs: number): string {
  if (r.timedOut) return `took longer than its ${(timeoutMs / 1000).toFixed(1)} s time limit`;
  if (r.signal) return `was killed by signal ${r.signal}`;
  if (r.exitCode === null) return "could not start";
  return `exited with code ${r.exitCode}`;
}

// The item reaches the command as {item} in its args and as BENCH_ITEM in its environment.
export function commandFor(c: Candidate, item: string): string[] {
  return [c.command, ...c.args.map((a) => a.replaceAll("{item}", item))];
}

// Positive when B is better: the share of A's value that B saves (or adds, for "higher").
export function relativeGain(a: number, b: number, direction: Direction): number {
  return direction === "lower" ? (a - b) / a : (b - a) / a;
}

// The time limit travels with the result so a kept failure can name it.
type Run = SlotResult & { timeoutMs: number };

export async function compare(opts: CompareOptions): Promise<Outcome> {
  const { config, seed } = opts;
  const [A, B] = config.candidates;
  const loop = { load: opts.load, sleep: opts.sleep };
  const pilots = new Map<string, number[]>([
    [A.name, []],
    [B.name, []],
  ]);
  let failure: { outcome: NonNullable<Outcome["failure"]>; result: Run } | undefined;
  let slotNo = 0;

  const runCandidate = async (
    c: Candidate,
    item: string,
    prefix: string,
  ): Promise<SlotRun<Run>> => {
    // After a confirmed failure the rest of the batch is skipped, not run.
    if (failure) return { result: failure.result };
    const timeoutMs = slotTimeoutMs({ pilotMs: pilots.get(c.name)!, factor: config.timeoutFactor });
    const result = await opts.runSlot({
      cmd: commandFor(c, item),
      ...(c.cwd !== undefined ? { cwd: c.cwd } : {}),
      env: { BENCH_ITEM: item },
      timeoutMs,
      slot: `${prefix}${String(slotNo++).padStart(4, "0")}`,
      sampleIntervalMs: config.sampleIntervalMs,
    });
    // The busy guard reads the candidate's own CPU time only from SlotRun.cpuMs.
    return { result: { ...result, timeoutMs }, cpuMs: result.cpuMs ?? undefined };
  };

  // Only runs the loop keeps (idle machine) count: a busy machine's timeout or crash is re-done.
  const keep = (name: string, { result }: KeptResult<Run>) => {
    if (failure) return;
    if (succeeded(result)) pilots.get(name)!.push(result.wallMs);
    else {
      failure = {
        result,
        outcome: {
          candidate: name,
          detail: describeFailure(result, result.timeoutMs),
          stderrPath: result.stderrPath,
        },
      };
    }
  };

  const outcome = (
    category: Outcome["category"],
    extra: Partial<Outcome> & Pick<Outcome, "runs">,
  ): Outcome => ({
    category,
    baseline: A.name,
    candidate: B.name,
    direction: config.direction,
    metric: config.metric,
    interval: null,
    minEffect: config.minEffect,
    ...extra,
  });
  const failed = (runs: Outcome["runs"]) => outcome("failed", { runs, failure: failure!.outcome });

  const measure = async (noise: number): Promise<Outcome> => {
    const none = { used: 0, max: config.maxRuns, redone: 0, dropped: 0, unknown: 0, tooSmall: 0 };
    if (failure) return failed(none);
    const minEffect = Math.max(config.minEffect, noise);
    const slots = buildSchedule({
      candidates: [A.name, B.name],
      items: config.items,
      repeats: Math.ceil(config.maxRuns / config.items.length),
      warmupRepeats: WARMUP_REPEATS,
      seed,
    });
    const byName = new Map([
      [A.name, A],
      [B.name, B],
    ]);
    const halves = new Map<string, { a?: number; b?: number }>();
    const diffs: number[] = [];
    let stop: StopResult | undefined;
    let pruned: string | undefined;
    const minTasks = opts.prune?.minTasks ?? PRUNE_DEFAULTS.minTasks;
    const pruning = opts.prune !== undefined && config.items.length >= minTasks;
    // Each item's readings on both sides, for the prune check.
    const perItem = new Map<string, { a: number[]; b: number[] }>();
    let redone = 0;
    let dropped = 0;
    let unknown = 0;
    let tooSmall = 0;
    for (let i = 0; i < slots.length; i += BATCH_SLOTS) {
      const out = await runSlots({
        ...loop,
        slots: slots.slice(i, i + BATCH_SLOTS),
        runOne: (slot) => runCandidate(byName.get(slot.candidate)!, slot.item, ""),
        onKept: (kept) => keep(kept.slot.candidate, kept),
      });
      redone += out.disturbed.filter((d) => d.requeued).length;
      dropped += out.dropped.length;
      if (failure) break;
      for (const { slot, result } of out.results) {
        if (slot.phase !== "measure") continue;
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
        // A pair is the same repeat and item measured on both sides.
        const key = `${slot.repeat}\u0000${slot.item}`;
        const half = halves.get(key) ?? {};
        if (slot.candidate === A.name) half.a = value;
        else half.b = value;
        const seen = perItem.get(slot.item) ?? { a: [], b: [] };
        (slot.candidate === A.name ? seen.a : seen.b).push(value);
        perItem.set(slot.item, seen);
        halves.set(key, half);
        if (half.a !== undefined && half.b !== undefined) {
          diffs.push(relativeGain(half.a, half.b, config.direction));
          halves.delete(key);
        }
      }
      if (diffs.length === 0) continue;
      stop = decideStop(diffs.slice(0, config.maxRuns), {
        minEffect,
        maxRuns: config.maxRuns,
        alpha: config.alpha,
      });
      if (stop.decision !== "continue") break;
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
    const runs = {
      used: Math.min(diffs.length, config.maxRuns),
      max: config.maxRuns,
      redone,
      dropped,
      unknown,
      tooSmall,
    };
    if (failure) return failed(runs);
    // Running out of schedule (dropped slots leave pairs unfinished) also counts as max-reached.
    const interval =
      stop?.lower !== undefined && stop.upper !== undefined
        ? { lower: stop.lower, upper: stop.upper }
        : null;
    if (pruned !== undefined) return outcome("loss", { interval, minEffect, runs, pruned });
    const category = !stop || stop.decision === "continue" ? "max-reached" : stop.decision;
    return outcome(category, { interval, minEffect, runs });
  };

  if (config.aaRepeats === 0) return measure(0);
  const aa = await compareAfterAA({
    ...loop,
    baseline: A.name,
    items: config.items,
    repeats: config.aaRepeats,
    warmupRepeats: WARMUP_REPEATS,
    seed: seedFrom(`${seed}:aa`),
    metric: config.metric,
    runOne: (slot) => runCandidate(A, slot.item, "aa-"),
    onKept: (kept) => keep(A.name, kept),
    compare: measure,
  });
  const aaRedone = aa.disturbed - aa.dropped;
  if (aa.ok) {
    const r = aa.result;
    return {
      ...r,
      runs: {
        ...r.runs,
        redone: r.runs.redone + aaRedone,
        dropped: r.runs.dropped + aa.dropped,
        unknown: r.runs.unknown + aa.unknown,
        tooSmall: r.runs.tooSmall + aa.tooSmall,
      },
    };
  }
  const runs = {
    used: 0,
    max: config.maxRuns,
    redone: aaRedone,
    dropped: aa.dropped,
    unknown: aa.unknown,
    tooSmall: aa.tooSmall,
  };
  return failure ? failed(runs) : outcome("too-noisy", { runs });
}
