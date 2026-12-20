// Machine memory shared by every project: the machine's idle level and, per command, recent good
// run times, how often its runs read busy during the run, and how long the machine took to calm
// down. One versioned file, merged after each batch with a temp file + rename; a missing or broken
// file means starting blind, never an error.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readVersioned, stamp } from "../contract/versioned.ts";
import { busyBetween, type LoadSource } from "./load.ts";

export const LEARNED_FILE = "learned.json";
export const LEARNED_KIND = "bench-learned";
export const LEARNED_SCHEMA = 1;
export const MAX_TIMES = 50;
export const MAX_IDLE = 20;
export const MAX_CALM = 50;

export type CommandMemory = {
  // Last good run times in ms, oldest first.
  times: number[];
  // Runs that started on a quiet machine, and how many of them read busy during the run.
  quietRuns: number;
  busyDuring: number;
  // How long the machine took to calm down before a run, in ms, when it had to wait.
  calmMs: number[];
};
export type LearnedData = { idle: number[]; commands: Record<string, CommandMemory> };

export const emptyLearned = (): LearnedData => ({ idle: [], commands: {} });
const emptyCommand = (): CommandMemory => ({ times: [], quietRuns: 0, busyDuring: 0, calmMs: [] });

// ~/.gg/bench unless BENCH_LEARN_DIR says otherwise.
export function learnDir(env: Record<string, string | undefined> = process.env): string {
  const set = env.BENCH_LEARN_DIR;
  return set !== undefined && set.trim() !== "" ? set : join(homedir(), ".gg", "bench");
}

// Only the command itself, never the project it runs in.
export function commandKey(command: string, args: readonly string[], item: string): string {
  return createHash("sha256")
    .update(JSON.stringify([command, args, item]))
    .digest("hex");
}

const numbers = (v: unknown, ok: (x: number) => boolean): number[] =>
  Array.isArray(v) ? v.filter((x): x is number => typeof x === "number" && ok(x)) : [];
const count = (v: unknown): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;
const positive = (x: number) => Number.isFinite(x) && x > 0;

function clean(raw: unknown): LearnedData {
  const out = emptyLearned();
  if (typeof raw !== "object" || raw === null) return out;
  const r = raw as { idle?: unknown; commands?: unknown };
  out.idle = numbers(r.idle, (x) => Number.isFinite(x) && x >= 0 && x <= 100).slice(-MAX_IDLE);
  if (typeof r.commands === "object" && r.commands !== null && !Array.isArray(r.commands)) {
    for (const [key, v] of Object.entries(r.commands)) {
      if (!/^[0-9a-f]{64}$/.test(key) || typeof v !== "object" || v === null) continue;
      const c = v as Record<string, unknown>;
      const quietRuns = count(c.quietRuns);
      out.commands[key] = {
        times: numbers(c.times, positive).slice(-MAX_TIMES),
        quietRuns,
        busyDuring: Math.min(quietRuns, count(c.busyDuring)),
        calmMs: numbers(c.calmMs, (x) => Number.isFinite(x) && x >= 0).slice(-MAX_CALM),
      };
    }
  }
  return out;
}

export function readLearned(dir: string): LearnedData {
  try {
    const file = join(dir, LEARNED_FILE);
    return clean(
      readVersioned<unknown>(readFileSync(file, "utf8"), {
        kind: LEARNED_KIND,
        current: LEARNED_SCHEMA,
        upgrades: {},
        file,
      }),
    );
  } catch {
    return emptyLearned();
  }
}

// Pure: what is on disk plus what this run learned, capped to the most recent entries.
export function mergeLearned(base: LearnedData, add: LearnedData): LearnedData {
  const out: LearnedData = { idle: [...base.idle, ...add.idle].slice(-MAX_IDLE), commands: {} };
  for (const key of new Set([...Object.keys(base.commands), ...Object.keys(add.commands)])) {
    const a = base.commands[key] ?? emptyCommand();
    const b = add.commands[key] ?? emptyCommand();
    out.commands[key] = {
      times: [...a.times, ...b.times].slice(-MAX_TIMES),
      quietRuns: a.quietRuns + b.quietRuns,
      busyDuring: a.busyDuring + b.busyDuring,
      calmMs: [...a.calmMs, ...b.calmMs].slice(-MAX_CALM),
    };
  }
  return out;
}

// Reads the file again, merges and replaces it in one rename; false when it could not be written.
export function writeLearned(dir: string, add: LearnedData): boolean {
  const file = join(dir, LEARNED_FILE);
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    const merged = mergeLearned(readLearned(dir), add);
    writeFileSync(temp, JSON.stringify(stamp(LEARNED_KIND, merged, LEARNED_SCHEMA)));
    renameSync(temp, file);
    return true;
  } catch {
    rmSync(temp, { force: true });
    return false;
  }
}

// Busy % over a quiet stretch at the start of a run.
export async function measureIdle(
  load: LoadSource,
  sleep: (ms: number) => Promise<unknown>,
  ms = 2000,
): Promise<number> {
  const a = load.snapshot();
  await sleep(ms);
  return busyBetween(a, load.snapshot());
}

export type LearnedStore = {
  // What was on disk when the run started plus what this process has flushed since.
  memory: LearnedData;
  idle: (busyPercent: number) => void;
  time: (key: string, ms: number) => void;
  during: (key: string, busy: boolean) => void;
  calm: (key: string, ms: number) => void;
  // Merges what was learned since the last flush into the file.
  flush: () => void;
};

// dir undefined: nothing is read or written, memory lives only in this process.
export function learnedStore(dir: string | undefined): LearnedStore {
  const memory = dir === undefined ? emptyLearned() : readLearned(dir);
  let pending = emptyLearned();
  const cmd = (key: string) => (pending.commands[key] ??= emptyCommand());
  return {
    memory,
    idle: (p) => {
      if (Number.isFinite(p) && p >= 0 && p <= 100) pending.idle.push(p);
    },
    time: (key, ms) => {
      if (positive(ms)) cmd(key).times.push(ms);
    },
    during: (key, busy) => {
      const c = cmd(key);
      c.quietRuns++;
      if (busy) c.busyDuring++;
    },
    calm: (key, ms) => {
      if (Number.isFinite(ms) && ms >= 0) cmd(key).calmMs.push(ms);
    },
    flush: () => {
      const add = pending;
      if (add.idle.length === 0 && Object.keys(add.commands).length === 0) return;
      pending = emptyLearned();
      // In place, so adaptive() calls later in the same process (bench loop) see it.
      Object.assign(memory, mergeLearned(memory, add));
      if (dir !== undefined) writeLearned(dir, add);
    },
  };
}
