// What bench run, plan and loop share to fit the busy guard to this machine: the busy line from the
// idle level (measured now plus remembered), the longest wait for quiet from the usual run time,
// the busy check chosen per candidate (unless the config sets one), successful busy runs kept once
// their re-runs ran out, and run times and busy readings remembered for next time.
import { busyLine, idleLevel, maxQuietWaitMs } from "../core/busyline.ts";
import { commandKey, learnedStore, measureIdle, type LearnedStore } from "../run/learned.ts";
import { osLoadSource, type LoadSource } from "../run/load.ts";
import { autoBusyCheck, type DuringCheck, type KeptResult, type LoopOptions } from "../run/loop.ts";
import type { Slot } from "../run/schedule.ts";
import type { Candidate, Config } from "./config.ts";
import { succeeded, type CandidateRunner, type Run } from "./runner.ts";

// A candidate whose remembered quiet-start runs read busy during the run this often starts before-only.
export const REMEMBERED_BUSY_SHARE = 0.9;
export const REMEMBERED_MIN_RUNS = 3;
export const IDLE_MS = 2000;

export type Adaptive = {
  learned: LearnedStore;
  remembered: (c: Candidate, item: string) => readonly number[];
  // Measures the idle level and sets the busy line; call once before the first run.
  start: () => Promise<void>;
  // runSlots options for slots whose candidate nameOf gives.
  loop: (nameOf: (slot: Slot) => Candidate, runner: CandidateRunner) => LoopOptions<Run>;
  // Remembers a kept run's time (good, quiet, run now).
  kept: (c: Candidate, k: KeptResult<Run>) => void;
  // Plain sentences about candidates checked only before their runs.
  notes: () => string[];
};

const keyOf = (c: Candidate, item: string) => commandKey(c.command, c.args, item);

export function adaptive({
  config,
  load = osLoadSource,
  sleep = (ms) => Bun.sleep(ms),
  learned = learnedStore(undefined),
}: {
  config: Config;
  load?: LoadSource;
  sleep?: (ms: number) => Promise<unknown>;
  learned?: LearnedStore;
}): Adaptive {
  const memory = learned.memory;
  const remembered = (c: Candidate, item: string) => memory.commands[keyOf(c, item)]?.times ?? [];
  const rememberedBeforeOnly = config.candidates
    .filter((c) => {
      let runs = 0;
      let busy = 0;
      for (const item of config.items) {
        const m = memory.commands[keyOf(c, item)];
        runs += m?.quietRuns ?? 0;
        busy += m?.busyDuring ?? 0;
      }
      return runs >= REMEMBERED_MIN_RUNS && busy >= REMEMBERED_BUSY_SHARE * runs;
    })
    .map((c) => c.name);
  const explicit = config.busyCheck;
  const auto = autoBusyCheck({ beforeOnly: explicit === undefined ? rememberedBeforeOnly : [] });
  let threshold = busyLine(idleLevel(undefined, memory.idle));

  return {
    learned,
    remembered,
    start: async () => {
      const now = await measureIdle(load, sleep, IDLE_MS);
      threshold = busyLine(idleLevel(now, memory.idle));
      learned.idle(now);
    },
    loop: (nameOf, runner) => {
      const autoCheck = auto.as((slot) => nameOf(slot).name);
      const checkDuring: DuringCheck = {
        checks: (slot) => (explicit === undefined ? autoCheck.checks(slot) : explicit !== "before"),
        record: (slot, busy) => {
          learned.during(keyOf(nameOf(slot), slot.item), busy);
          if (explicit === undefined) autoCheck.record(slot, busy);
        },
      };
      return {
        load,
        sleep,
        threshold: () => threshold,
        maxWaitMs: (slot) => maxQuietWaitMs(runner.usualMs(nameOf(slot), slot.item)),
        checkDuring,
        keepBusy: succeeded,
        onWait: (slot, ms, quiet) => {
          if (quiet) learned.calm(keyOf(nameOf(slot), slot.item), ms);
        },
      };
    },
    kept: (c, k) => {
      if (!k.busy && !k.resumed && succeeded(k.result)) {
        learned.time(keyOf(c, k.slot.item), k.result.wallMs);
      }
    },
    notes: () => {
      const out: string[] = [];
      const remembered = rememberedBeforeOnly.filter(() => explicit === undefined);
      if (remembered.length > 0) {
        out.push(
          `Checked for a busy machine only before each run of ${remembered.join(", ")}: earlier runs always looked busy while they ran.`,
        );
      }
      if (auto.switched.length > 0) {
        out.push(
          `Checked for a busy machine only before each run of ${auto.switched.join(", ")} after its first 3 runs all looked busy while they ran (likely its own helper processes).`,
        );
      }
      return out;
    },
  };
}
