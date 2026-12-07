// `bench plan`: a short pilot measures how much each candidate's runs vary and suggests a maxRuns
// for the config's minEffect. It never writes the config or the history.
import { detectableEffect, pooledCv, runsForCv } from "../core/plan.ts";
import { seedFrom } from "../core/rng.ts";
import { zForLevel } from "../core/stats.ts";
import { checkNoise } from "../run/aa.ts";
import {
  metricReading,
  runSlot as realRunSlot,
  slotTimeoutMs,
  type RunSlotOptions,
  type SlotResult,
} from "../run/command.ts";
import type { LoadSource } from "../run/load.ts";
import { runSlots, type KeptResult, type SlotRun } from "../run/loop.ts";
import { withRun } from "../run/retention.ts";
import { buildSchedule } from "../run/schedule.ts";
import { commandFor, describeFailure, succeeded, WARMUP_REPEATS } from "./compare.ts";
import type { Candidate, Config } from "./config.ts";
import { count, percent } from "./explain.ts";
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
};

export type PilotData = {
  // Candidate name -> item -> metric values of the good measured runs.
  values: Record<string, Record<string, number[]>>;
  // Same-vs-same noise from the A/A check; 0 when aaRepeats is 0.
  noise: number;
  redone: number;
  unknown: number;
  tooSmall: number;
};

export type Pilot =
  | ({ kind: "ok" } & PilotData)
  | { kind: "too-noisy"; reason: string }
  | { kind: "failed"; candidate: string; detail: string; stderrPath: string };

type Run = SlotResult & { timeoutMs: number };

const dropped = (n: number) => `${n} run(s) dropped because the machine stayed busy`;

export async function runPilot(opts: PilotOptions): Promise<Pilot> {
  const { config, seed } = opts;
  const [A, B] = config.candidates;
  const loop = { load: opts.load, sleep: opts.sleep };
  const wall = new Map<string, number[]>([
    [A.name, []],
    [B.name, []],
  ]);
  let failure: { result: Run; pilot: Extract<Pilot, { kind: "failed" }> } | undefined;
  let slotNo = 0;

  const runCandidate = async (
    c: Candidate,
    item: string,
    prefix: string,
  ): Promise<SlotRun<Run>> => {
    if (failure) return { result: failure.result };
    const timeoutMs = slotTimeoutMs({ pilotMs: wall.get(c.name)!, factor: config.timeoutFactor });
    const result = await opts.runSlot({
      cmd: commandFor(c, item),
      env: { BENCH_ITEM: item },
      timeoutMs,
      slot: `${prefix}${String(slotNo++).padStart(4, "0")}`,
      sampleIntervalMs: config.sampleIntervalMs,
    });
    return { result: { ...result, timeoutMs }, cpuMs: result.cpuMs ?? undefined };
  };

  const keep = (name: string, { result }: KeptResult<Run>) => {
    if (failure) return;
    if (succeeded(result)) wall.get(name)!.push(result.wallMs);
    else {
      failure = {
        result,
        pilot: {
          kind: "failed",
          candidate: name,
          detail: describeFailure(result, result.timeoutMs),
          stderrPath: result.stderrPath,
        },
      };
    }
  };

  let noise = 0;
  let redone = 0;
  let unknown = 0;
  let tooSmall = 0;
  if (config.aaRepeats > 0) {
    const aa = await checkNoise({
      ...loop,
      baseline: A.name,
      items: config.items,
      repeats: config.aaRepeats,
      warmupRepeats: WARMUP_REPEATS,
      seed: seedFrom(`${seed}:aa`),
      metric: config.metric,
      runOne: (slot) => runCandidate(A, slot.item, "aa-"),
      onKept: (kept) => keep(A.name, kept),
    });
    if (failure) return failure.pilot;
    if (!aa.ok) return { kind: "too-noisy", reason: aa.reason };
    noise = aa.noise;
    redone += aa.disturbed - aa.dropped;
    unknown += aa.unknown;
    tooSmall += aa.tooSmall;
  }

  const byName = new Map([
    [A.name, A],
    [B.name, B],
  ]);
  const out = await runSlots({
    ...loop,
    slots: buildSchedule({
      candidates: [A.name, B.name],
      items: config.items,
      // Spread is measured within one item, so each item needs at least 2 runs.
      repeats: Math.max(2, Math.ceil(opts.runs / config.items.length)),
      warmupRepeats: WARMUP_REPEATS,
      seed,
    }),
    runOne: (slot) => runCandidate(byName.get(slot.candidate)!, slot.item, ""),
    onKept: (kept) => keep(kept.slot.candidate, kept),
  });
  if (failure) return failure.pilot;
  if (out.dropped.length > 0) return { kind: "too-noisy", reason: dropped(out.dropped.length) };
  redone += out.disturbed.length;

  const values: PilotData["values"] = { [A.name]: {}, [B.name]: {} };
  for (const { slot, result } of out.results) {
    if (slot.phase !== "measure") continue;
    const value = metricReading(result, config.metric);
    if (value === "missing") unknown++;
    else if (value === "too-small") tooSmall++;
    else (values[slot.candidate]![slot.item] ??= []).push(value);
  }
  return { kind: "ok", values, noise, redone, unknown, tooSmall };
}

const runsText = (n: number) => `${count(n)} run${n === 1 ? "" : "s"}`;

// Pure: turns pilot data into plain-words advice; ok is false when no spread could be measured.
export function advise(pilot: PilotData, config: Config): { ok: boolean; text: string } {
  const z = zForLevel(1 - config.alpha);
  const target = Math.max(config.minEffect, pilot.noise);
  const names = config.candidates.map((c) => c.name);
  const sizes = names.map((name) =>
    Object.values(pilot.values[name] ?? {}).reduce((s, xs) => s + xs.length, 0),
  );
  const lines = [
    `Pilot: ${sizes.map((n, i) => `${runsText(n)} of ${names[i]}`).join(" and ")}. ` +
      `Spread is how much one candidate's runs vary, as a share of their average.`,
  ];
  if (pilot.noise > config.minEffect) {
    lines.push(
      `The same-vs-same check measured ${percent(pilot.noise)}% noise, more than minEffect ` +
        `(${percent(config.minEffect)}%), so the advice aims at ${percent(target)}%, the size bench run will use.`,
    );
  }

  const per = names.map((name) => {
    const cv = pooledCv(pilot.values[name] ?? {});
    const runs = cv === undefined ? undefined : runsForCv(cv, { z, relativeError: target });
    return { name, cv, runs };
  });
  let ok = true;
  for (const { name, cv, runs } of per) {
    if (cv === undefined) {
      ok = false;
      lines.push(`- ${name}: spread unknown (too few good runs with a reading on any item).`);
      continue;
    }
    const need =
      runs === undefined
        ? ""
        : ` Seeing a ${percent(target)}% difference takes about ${runsText(runs)};`;
    lines.push(
      `- ${name}: spread ${percent(cv)}%.${need} with maxRuns ${count(config.maxRuns)} it can see ` +
        `differences down to ${percent(detectableEffect(cv, config.maxRuns, z))}%.`,
    );
  }
  if (!ok) {
    lines.push("No run count suggested: check that both candidates run and produce the metric.");
    return { ok, text: lines.join("\n") };
  }
  if (target === 0) {
    lines.push(
      "minEffect is 0, so no run count is ever enough to rule out every difference; " +
        "set minEffect to the smallest difference you care about to get a suggestion.",
    );
    return { ok, text: lines.join("\n") };
  }
  const noisiest = per.reduce((a, b) => (b.runs! > a.runs! ? b : a));
  const suggested = Math.max(MIN_MAX_RUNS, noisiest.runs!);
  lines.push(
    `Put this in your config: "maxRuns": ${suggested}`,
    `Why: ${noisiest.name} varies the most (spread ${percent(noisiest.cv!)}%), and telling a ` +
      `${percent(target)}% difference apart from that takes about ${runsText(noisiest.runs!)}. ` +
      `This is an upper estimate: bench run stops as soon as the answer is clear, usually sooner.`,
  );
  return { ok, text: lines.join("\n") };
}

export function explainPilot(pilot: Pilot, config: Config): { ok: boolean; text: string } {
  if (pilot.kind === "too-noisy") {
    return {
      ok: false,
      text: `Can't plan: the machine is too noisy (${pilot.reason}). Close heavy programs and try again.`,
    };
  }
  if (pilot.kind === "failed") {
    return {
      ok: false,
      text: `Can't plan: ${pilot.candidate} ${pilot.detail}. Its error output is in ${pilot.stderrPath}.`,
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
