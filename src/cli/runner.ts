// The candidate runner shared by bench run and bench plan: time limits from earlier good runs,
// before/after steps, failures handled per onFailure, a per candidate+item tally, and the
// once-per-run setup, version checks and teardown.
import { readFileSync } from "node:fs";
import { median } from "../core/stats.ts";
import { slotTimeoutMs, type RunSlotOptions, type SlotResult } from "../run/command.ts";
import type { KeptResult, SlotRun } from "../run/loop.ts";
import type { Slot } from "../run/schedule.ts";
import type { Candidate, Config, Step } from "./config.ts";

export type SlotFn = (opts: Omit<RunSlotOptions, "runId" | "root">) => Promise<SlotResult>;
// The time limit travels with the result so a kept failure can name it.
export type Run = SlotResult & { timeoutMs: number };
// text: a full sentence that replaces the usual "<candidate> <detail>" wording.
export type Failure = { candidate: string; detail: string; stderrPath: string; text?: string };
export type TallyCell = { runs: number; failed: number };
// Candidate name -> item -> measured runs and how many of them failed.
export type Tally = Record<string, Record<string, TallyCell>>;

export const STEP_TIMEOUT_MS = 600_000;

export const succeeded = (r: SlotResult): boolean =>
  r.exitCode === 0 && !r.timedOut && r.signal === null && Number.isFinite(r.wallMs);

// Never started at all: no exit code, no timeout, no signal. Counting mode still stops on it.
const couldNotStart = (r: SlotResult): boolean =>
  r.exitCode === null && !r.timedOut && r.signal === null;

export function describeFailure(r: SlotResult, timeoutMs: number): string {
  if (r.timedOut) return `took longer than its ${(timeoutMs / 1000).toFixed(1)} s time limit`;
  if (r.signal) return `was killed by signal ${r.signal}`;
  if (r.exitCode === null) return "could not start";
  return `exited with code ${r.exitCode}`;
}

const fill = (args: readonly string[], item: string) =>
  args.map((a) => a.replaceAll("{item}", item));

// The item reaches the command as {item} in its args and as BENCH_ITEM in its environment.
export function commandFor(c: Candidate | Step, item: string): string[] {
  return [c.command, ...fill(c.args, item)];
}

const stepText = (s: Step) => [s.command, ...s.args].join(" ");

export type CandidateRunner = {
  // Runs one measured (or A/A) slot of a candidate; skipped once a failure stopped the run.
  // A run that hits its time limit is tried once more at double the limit before it counts.
  run: (c: Candidate, item: string, prefix: string) => Promise<SlotRun<Run>>;
  // onKept: records pilot times, failures and (when tallied) the per-item tally.
  keep: (name: string, kept: KeptResult<Run>, tallied: boolean) => void;
  // runSlots hooks for a candidate's before/after steps; `who` maps a slot to its candidate.
  hooks: (who: (slot: Slot) => Candidate) => {
    prepare: (slot: Slot) => Promise<void>;
    finish: (slot: Slot) => Promise<void>;
  };
  failure: () => Failure | undefined;
  // True when this kept run counts as a failed run (counting mode), so it stays out of the statistics.
  counted: (r: SlotResult) => boolean;
  tally: Tally;
  pilots: Map<string, number[]>;
  // The candidate's usual run time: this run's median good time, else the remembered one.
  usualMs: (c: Candidate, item: string) => number | undefined;
};

export type RunnerOptions = {
  // Good run times remembered from earlier runs of the same command and item.
  remembered?: (c: Candidate, item: string) => readonly number[];
};

export function createRunner(
  config: Config,
  runSlot: SlotFn,
  opts: RunnerOptions = {},
): CandidateRunner {
  const count = config.onFailure === "count";
  const pilots = new Map<string, number[]>(config.candidates.map((c) => [c.name, []]));
  const tally: Tally = Object.fromEntries(config.candidates.map((c) => [c.name, {}]));
  let failure: { failure: Failure; result: Run } | undefined;
  let slotNo = 0;
  let stepNo = 0;

  const run = async (c: Candidate, item: string, prefix: string): Promise<SlotRun<Run>> => {
    // After a confirmed failure the rest of the batch is skipped, not run.
    if (failure) return { result: failure.result };
    const first = slotTimeoutMs({
      pilotMs: pilots.get(c.name)!,
      rememberedMs: opts.remembered?.(c, item) ?? [],
      factor: config.timeoutFactor,
    });
    const slot = `${prefix}${String(slotNo++).padStart(4, "0")}`;
    const once = (timeoutMs: number, suffix: string) =>
      runSlot({
        cmd: commandFor(c, item),
        ...(c.cwd !== undefined ? { cwd: c.cwd } : {}),
        env: { BENCH_ITEM: item },
        timeoutMs,
        slot: `${slot}${suffix}`,
        sampleIntervalMs: config.sampleIntervalMs,
        reported: true,
      });
    let timeoutMs = first;
    let result = await once(timeoutMs, "");
    if (result.timedOut) {
      timeoutMs = first * 2;
      result = await once(timeoutMs, "-retry");
    }
    // The busy guard reads the candidate's own CPU time only from SlotRun.cpuMs.
    return { result: { ...result, timeoutMs }, cpuMs: result.cpuMs ?? undefined };
  };

  const counted = (r: SlotResult) => count && !succeeded(r) && !couldNotStart(r);

  // Only runs the loop keeps (idle machine) count: a busy machine's timeout or crash is re-done.
  const keep = (name: string, { slot, result }: KeptResult<Run>, tallied: boolean) => {
    if (failure) return;
    const ok = succeeded(result);
    if (ok) pilots.get(name)!.push(result.wallMs);
    else if (!counted(result)) {
      failure = {
        result,
        failure: {
          candidate: name,
          detail: describeFailure(result, result.timeoutMs),
          stderrPath: result.stderrPath,
        },
      };
      return;
    }
    if (tallied && slot.phase === "measure") {
      const cell = ((tally[name] ??= {})[slot.item] ??= { runs: 0, failed: 0 });
      cell.runs++;
      if (!ok) cell.failed++;
    }
  };

  const step = async (c: Candidate, which: "before" | "after", item: string) => {
    const s = c[which];
    if (!s || failure) return;
    const r = await runSlot({
      cmd: commandFor(s, item),
      ...(c.cwd !== undefined ? { cwd: c.cwd } : {}),
      env: { BENCH_ITEM: item, BENCH_CANDIDATE: c.name },
      timeoutMs: STEP_TIMEOUT_MS,
      slot: `step-${String(stepNo++).padStart(4, "0")}-${which}`,
      sampleIntervalMs: config.sampleIntervalMs,
    });
    if (succeeded(r)) return;
    failure = {
      result: { ...r, timeoutMs: STEP_TIMEOUT_MS },
      failure: {
        candidate: c.name,
        detail: `${which} step "${stepText(s)}" ${describeFailure(r, STEP_TIMEOUT_MS)}`,
        stderrPath: r.stderrPath,
      },
    };
  };

  return {
    run,
    keep,
    hooks: (who) => ({
      prepare: (slot) => step(who(slot), "before", slot.item),
      finish: (slot) => step(who(slot), "after", slot.item),
    }),
    failure: () => failure?.failure,
    counted,
    tally,
    pilots,
    usualMs: (c, item) =>
      median(pilots.get(c.name) ?? []) ?? median(opts.remembered?.(c, item) ?? []),
  };
}

function firstLine(paths: string[]): string {
  for (const p of paths) {
    let text = "";
    try {
      text = readFileSync(p, "utf8");
    } catch {
      continue;
    }
    const line = text.split(/\r?\n/).find((l) => l.trim() !== "");
    if (line !== undefined) return line.trim();
  }
  return "";
}

function readAll(paths: string[]): string {
  return paths
    .map((p) => {
      try {
        return readFileSync(p, "utf8");
      } catch {
        return "";
      }
    })
    .join("\n");
}

export type Prepared =
  | { ok: true; versions: Record<string, string> }
  | { ok: false; failure: Failure; versions: Record<string, string> };

// Setup once, then every candidate's version check; a failure names the step and its output.
export async function prepareRun(config: Config, runSlot: SlotFn): Promise<Prepared> {
  const versions: Record<string, string> = {};
  if (config.setup) {
    const r = await runSlot({
      cmd: commandFor(config.setup, ""),
      timeoutMs: STEP_TIMEOUT_MS,
      slot: "setup",
      sampleIntervalMs: config.sampleIntervalMs,
    });
    if (!succeeded(r)) {
      return {
        ok: false,
        versions,
        failure: {
          candidate: "setup",
          detail: `"${stepText(config.setup)}" ${describeFailure(r, STEP_TIMEOUT_MS)}`,
          stderrPath: r.stderrPath,
        },
      };
    }
  }
  for (const [i, c] of config.candidates.entries()) {
    const v = c.version;
    if (!v) continue;
    const r = await runSlot({
      cmd: commandFor(v, ""),
      ...(c.cwd !== undefined ? { cwd: c.cwd } : {}),
      env: { BENCH_CANDIDATE: c.name },
      timeoutMs: STEP_TIMEOUT_MS,
      slot: `version-${i}`,
      sampleIntervalMs: config.sampleIntervalMs,
    });
    const paths = [r.stdoutPath, r.stderrPath];
    const printed = firstLine(paths);
    if (!succeeded(r)) {
      return {
        ok: false,
        versions,
        failure: {
          candidate: c.name,
          detail: `'s version check "${stepText(v)}" ${describeFailure(r, STEP_TIMEOUT_MS)}`,
          stderrPath: r.stderrPath,
          text: `No answer: ${c.name}'s version check "${stepText(v)}" ${describeFailure(r, STEP_TIMEOUT_MS)}. Its error output is in ${r.stderrPath}.`,
        },
      };
    }
    versions[c.name] = printed;
    if (!readAll(paths).includes(v.contains)) {
      return {
        ok: false,
        versions,
        failure: {
          candidate: c.name,
          detail: `'s version check printed "${printed}", expected "${v.contains}"`,
          stderrPath: r.stderrPath,
          text: `No answer: ${c.name}'s version check printed "${printed}", expected "${v.contains}".`,
        },
      };
    }
  }
  return { ok: true, versions };
}

// Teardown once at the end; a failure is a warning, never a change of verdict.
export async function teardownRun(config: Config, runSlot: SlotFn): Promise<string | null> {
  if (!config.teardown) return null;
  try {
    const r = await runSlot({
      cmd: commandFor(config.teardown, ""),
      timeoutMs: STEP_TIMEOUT_MS,
      slot: "teardown",
      sampleIntervalMs: config.sampleIntervalMs,
    });
    if (succeeded(r)) return null;
    return `Warning: teardown "${stepText(config.teardown)}" ${describeFailure(r, STEP_TIMEOUT_MS)}; its error output is in ${r.stderrPath}.`;
  } catch (e) {
    return `Warning: teardown "${stepText(config.teardown)}" could not run (${(e as Error).message}).`;
  }
}
