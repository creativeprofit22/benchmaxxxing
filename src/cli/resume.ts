// Resume for bench run: every kept run is appended to <root>/.gg/bench/resume/<configHash>.jsonl
// under a code key (git commit + uncommitted changes + untracked file names) and the seed. A rerun
// with the same config, seed and code reuses those runs instead of running them again; anything
// changed starts fresh. Outside git there is no resume. The file goes once the run has its answer.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { readVersioned, stamp } from "../contract/versioned.ts";
import type { Slot } from "../run/schedule.ts";
import { gitCommit } from "./run.ts";
import type { Run } from "./runner.ts";

export const RESUME_DIR = ".gg/bench/resume";
export const RESUME_KIND = "bench-resume";
export const RESUME_SCHEMA = 1;

export type CodeKeyFn = (root: string) => string | null;

function git(root: string, args: string[]): string | null {
  const r = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 512 * 1024 * 1024,
  });
  return r.status === 0 ? r.stdout : null;
}

// The code being measured: commit, uncommitted changes and untracked file names; null outside git.
export function gitCodeKey(root: string): string | null {
  const commit = gitCommit(root);
  if (commit === null) return null;
  const diff = git(root, ["diff", "HEAD", "--binary"]);
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (diff === null || untracked === null) return null;
  // bench's own scratch (this file included) must never change the key.
  const names = untracked
    .split("\0")
    .filter((p) => p !== "" && !p.startsWith(".gg/"))
    .sort();
  return createHash("sha256")
    .update([commit, diff, names.join("\n")].join("\0"))
    .digest("hex");
}

export const slotKey = (s: Slot): string =>
  `${s.phase}:${s.index}:${s.repeat}:${s.item}:${s.candidate}`;

// "auto": busyCheck left out of the config, so bench picks the check per candidate.
export type ResumeBusyCheck = "auto" | "before" | "before-and-during";
// busyCheck is not always in the config hash (old configs keep theirs), so it is kept here too.
type Header = {
  configHash: string;
  configPath: string;
  seed: number;
  codeKey: string;
  busyCheck?: ResumeBusyCheck;
};
// The passed A/A noise check and its counts, so it is not run again.
export type StoredAa = {
  noise: number;
  redone: number;
  dropped: number;
  busyKept: number;
  unknown: number;
  tooSmall: number;
};
type Line =
  | { type: "aa"; aa: StoredAa }
  | { type: "run"; key: string; result: Run; busy?: boolean };

export type ResumeStore = {
  // The seed to use: the given one, else a stopped run's, else a new one.
  seed: number;
  // A stored result for this slot, from a stopped run with the same config, seed and code.
  stored: (slot: Slot) => { result: Run; busy?: boolean } | undefined;
  aa: StoredAa | undefined;
  // How many stored runs were loaded.
  reused: number;
  // Why nothing was reused (code or config changed, outside git), when that is worth saying.
  note: string | undefined;
  saveAa: (aa: StoredAa) => void;
  saveRun: (slot: Slot, result: Run, busy: boolean) => void;
  // The run has its answer: the file goes.
  finish: () => void;
};

const nothing = (seed: number, note: string | undefined): ResumeStore => ({
  seed,
  stored: () => undefined,
  aa: undefined,
  reused: 0,
  note,
  saveAa: () => {},
  saveRun: () => {},
  finish: () => {},
});

function readHeader(file: string): Header | undefined {
  try {
    const first = readFileSync(file, "utf8").split(/\r?\n/, 1)[0] ?? "";
    const h = readVersioned<Header>(first, {
      kind: RESUME_KIND,
      current: RESUME_SCHEMA,
      upgrades: {},
      file,
    });
    return typeof h?.codeKey === "string" && typeof h.seed === "number" ? h : undefined;
  } catch {
    return undefined;
  }
}

export function openResume({
  root,
  configHash,
  configPath,
  seed: given,
  newSeed,
  codeKey,
  busyCheck,
}: {
  root: string;
  configHash: string;
  configPath: string;
  // undefined: no --seed and none in the config; a stopped run's seed is used, else newSeed().
  seed: number | undefined;
  newSeed: () => number;
  codeKey: string | null;
  busyCheck: ResumeBusyCheck;
}): ResumeStore {
  if (codeKey === null) {
    return nothing(
      given ?? newSeed(),
      "Not in a git repository, so a stopped run will start over next time.",
    );
  }
  const dir = join(root, RESUME_DIR);
  const file = join(dir, `${configHash}.jsonl`);
  const path = resolve(configPath);
  let note: string | undefined;

  // A stopped run of the same config file under another hash: its config changed.
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      const other = join(dir, name);
      if (other === file || !name.endsWith(".jsonl")) continue;
      if (readHeader(other)?.configPath === path) {
        note = "The config changed since a stopped run, so this run started fresh.";
        rmSync(other, { force: true });
      }
    }
  }

  const runs = new Map<string, { result: Run; busy?: boolean }>();
  let aa: StoredAa | undefined;
  const old = existsSync(file) ? readHeader(file) : undefined;
  const seed = given ?? (old?.codeKey === codeKey ? old.seed : newSeed());
  const header: Header = { configHash, configPath: path, seed, codeKey, busyCheck };
  const oldBusyCheck = old?.busyCheck ?? "auto";
  if (old && old.codeKey === codeKey && old.seed === seed && oldBusyCheck === busyCheck) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/).slice(1);
    for (const text of lines) {
      if (text.trim() === "") continue;
      try {
        const line = JSON.parse(text) as Line;
        if (line.type === "aa" && typeof line.aa?.noise === "number") aa = line.aa;
        else if (line.type === "run" && typeof line.key === "string" && line.result) {
          runs.set(
            line.key,
            line.busy ? { result: line.result, busy: true } : { result: line.result },
          );
        }
      } catch {
        // A line cut short by the interruption: the runs before it still count.
      }
    }
  } else {
    if (old) {
      note =
        old.codeKey !== codeKey
          ? "The code changed since a stopped run, so this run started fresh."
          : old.seed !== seed
            ? "The seed changed since a stopped run, so this run started fresh."
            : "The busy check setting changed since a stopped run, so this run started fresh.";
    }
    rmSync(file, { force: true });
  }

  let started = existsSync(file);
  const append = (line: Line) => {
    try {
      if (!started) {
        mkdirSync(dir, { recursive: true });
        appendFileSync(file, `${JSON.stringify(stamp(RESUME_KIND, header, RESUME_SCHEMA))}\n`);
        started = true;
      }
      appendFileSync(file, `${JSON.stringify(line)}\n`);
    } catch {
      // Resume is a convenience: a write that fails only means starting over next time.
    }
  };
  return {
    seed,
    stored: (slot) => runs.get(slotKey(slot)),
    aa,
    reused: runs.size,
    note,
    saveAa: (a) => append({ type: "aa", aa: a }),
    saveRun: (slot, result, busy) =>
      append({ type: "run", key: slotKey(slot), result, ...(busy ? { busy: true } : {}) }),
    finish: () => rmSync(file, { force: true }),
  };
}
