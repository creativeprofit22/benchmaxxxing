// Reads and checks a `bench run` config by hand: every problem names the field and what it expects.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentConnector } from "../connect/agent.ts";
import { agentConnectors } from "../connect/connectors.ts";
import type { Registry } from "../contract/registry.ts";
import { REPORTED_NAME } from "../core/reported.ts";
import { parseRivals, type Rival } from "../core/rivals.ts";
import { agentConfigHash, parseAgentConfig, type AgentConfig } from "./agent-config.ts";
import { BUILTIN_METRICS, type Metric } from "../run/command.ts";

export type { Metric, Rival };

export type Direction = "lower" | "higher";
export const METRICS: readonly Metric[] = BUILTIN_METRICS;
export const MAX_CANDIDATES = 8;
// An untimed command around the measured ones; {item} in args is replaced like a candidate's.
export type Step = { command: string; args: string[] };
// Run once after setup; its stdout + stderr must contain `contains`.
export type VersionCheck = Step & { contains: string };
export type OnFailure = "stop" | "count";
export type BusyCheck = "before-and-during" | "before";
// cwd is set only by code (bench loop runs each side in its own worktree), never read from a file.
export type Candidate = {
  name: string;
  command: string;
  args: string[];
  cwd?: string;
  before?: Step;
  after?: Step;
  version?: VersionCheck;
};
export type Config = {
  // 2 to 8; the last is "yours", every earlier one a rival it is compared with.
  candidates: [Candidate, Candidate, ...Candidate[]];
  items: string[];
  metric: Metric;
  direction: Direction;
  minEffect: number;
  maxRuns: number;
  alpha: number;
  timeoutFactor: number;
  seed?: number;
  aaRepeats: number;
  sampleIntervalMs: number;
  // "count": a failed run is tallied and left out of the statistics instead of stopping the run;
  // parseConfig always fills it in, configs built in code may leave it out ("stop").
  onFailure?: OnFailure;
  // "before": the busy guard skips the during-run check (launched apps, services); "before-and-during"
  // always checks both; left out, bench chooses per candidate from what it measures.
  busyCheck?: BusyCheck;
  setup?: Step;
  teardown?: Step;
  // Competitor packages checked by `bench fresh`; not part of what is measured.
  rivals?: Rival[];
};
export type ConfigResult = { ok: true; config: Config } | { ok: false; errors: string[] };

export const CONFIG_DEFAULTS = Object.freeze({
  metric: "wallMs",
  direction: "lower",
  minEffect: 0.02,
  maxRuns: 1000,
  alpha: 0.05,
  timeoutFactor: 5,
  aaRepeats: 5,
  sampleIntervalMs: 50,
  onFailure: "stop",
} as const);

const FIELDS = [
  "candidates",
  "items",
  "metric",
  "direction",
  "minEffect",
  "maxRuns",
  "alpha",
  "timeoutFactor",
  "seed",
  "aaRepeats",
  "sampleIntervalMs",
  "onFailure",
  "busyCheck",
  "setup",
  "teardown",
  "rivals",
];
const CANDIDATE_FIELDS = ["name", "command", "args", "before", "after", "version"];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const show = (v: unknown): string => (v === undefined ? "nothing" : JSON.stringify(v));

export function parseConfig(raw: unknown): ConfigResult {
  if (!isObject(raw)) {
    return { ok: false, errors: [`config: expected a JSON object, got ${show(raw)}`] };
  }
  const errors: string[] = [];
  const bad = (field: string, expected: string, got: unknown) =>
    errors.push(`${field}: expected ${expected}, got ${show(got)}`);
  const unknownKeys = (obj: Record<string, unknown>, known: string[], prefix: string) => {
    for (const key of Object.keys(obj)) {
      if (!known.includes(key)) {
        errors.push(`${prefix}${key}: unknown field, expected one of ${known.join(", ")}`);
      }
    }
  };
  unknownKeys(raw, FIELDS, "");

  const step = (
    v: unknown,
    field: string,
    withContains = false,
  ): Step | VersionCheck | undefined => {
    if (v === undefined) return undefined;
    const like = withContains
      ? '{"command": "bun", "args": ["--version"], "contains": "1.2.3"}'
      : '{"command": "bun", "args": ["build.ts"]}';
    if (!isObject(v)) {
      bad(field, `an object like ${like}`, v);
      return undefined;
    }
    unknownKeys(
      v,
      withContains ? ["command", "args", "contains"] : ["command", "args"],
      `${field}.`,
    );
    const args = v.args ?? [];
    let ok = true;
    if (!isText(v.command)) {
      bad(`${field}.command`, "a non-empty string", v.command);
      ok = false;
    }
    if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
      bad(`${field}.args`, "a list of strings", v.args);
      ok = false;
    }
    if (withContains && !isText(v.contains)) {
      bad(`${field}.contains`, "the non-empty text the version output must contain", v.contains);
      ok = false;
    }
    if (!ok) return undefined;
    const out: Step = { command: v.command as string, args: [...(args as string[])] };
    return withContains ? { ...out, contains: v.contains as string } : out;
  };

  const candidates: Candidate[] = [];
  const rc = raw.candidates;
  if (!Array.isArray(rc) || rc.length < 2 || rc.length > MAX_CANDIDATES) {
    bad("candidates", `a list of 2 to ${MAX_CANDIDATES} candidates, yours last`, rc);
  } else {
    rc.forEach((c: unknown, i) => {
      const f = `candidates[${i}]`;
      if (!isObject(c)) {
        bad(f, 'an object like {"name": "A", "command": "bun", "args": []}', c);
        return;
      }
      unknownKeys(c, CANDIDATE_FIELDS, `${f}.`);
      const args = c.args ?? [];
      if (!isText(c.name)) bad(`${f}.name`, "a non-empty string", c.name);
      if (!isText(c.command)) bad(`${f}.command`, "a non-empty string", c.command);
      if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
        bad(`${f}.args`, "a list of strings", c.args);
      }
      const before = step(c.before, `${f}.before`);
      const after = step(c.after, `${f}.after`);
      const version = step(c.version, `${f}.version`, true) as VersionCheck | undefined;
      if (isText(c.name) && isText(c.command) && Array.isArray(args)) {
        const cand: Candidate = { name: c.name, command: c.command, args: [...(args as string[])] };
        if (before) cand.before = before;
        if (after) cand.after = after;
        if (version) cand.version = version;
        candidates.push(cand);
      }
    });
    const seen = new Map<string, number>();
    rc.forEach((c: unknown, i) => {
      if (!isObject(c) || !isText(c.name)) return;
      const first = seen.get(c.name);
      if (first !== undefined) {
        bad(`candidates[${i}].name`, `a name different from candidates[${first}].name`, c.name);
      } else seen.set(c.name, i);
    });
  }
  const setup = step(raw.setup, "setup");
  const teardown = step(raw.teardown, "teardown");

  const items: string[] = [];
  const ri = raw.items;
  if (!Array.isArray(ri) || ri.length === 0) {
    bad("items", "a non-empty list of strings", ri);
  } else {
    ri.forEach((item: unknown, i) => {
      if (!isText(item)) bad(`items[${i}]`, "a non-empty string", item);
      else if (items.includes(item)) bad(`items[${i}]`, "each item only once", item);
      else items.push(item);
    });
  }

  const pick = <T>(key: string, fallback: T, valid: (v: unknown) => boolean, expected: string) => {
    const v = raw[key];
    if (v === undefined) return fallback;
    if (!valid(v)) {
      bad(key, expected, v);
      return fallback;
    }
    return v as T;
  };
  const d = CONFIG_DEFAULTS;
  // "wall-time" is the name before cpuMs and peakMemoryBytes existed.
  const rawMetric = pick<Metric | "wall-time">(
    "metric",
    d.metric,
    (v) => typeof v === "string" && (v === "wall-time" || REPORTED_NAME.test(v)),
    '"wallMs", "cpuMs", "peakMemoryBytes" or the name of a number the command prints as ' +
      '"BENCH <name>=<number>" (a letter, then letters, digits or _)',
  );
  const metric: Metric = rawMetric === "wall-time" ? "wallMs" : rawMetric;
  const direction = pick<Direction>(
    "direction",
    d.direction,
    (v) => v === "lower" || v === "higher",
    '"lower" or "higher"',
  );
  const minEffect = pick(
    "minEffect",
    d.minEffect,
    (v) => isNumber(v) && v >= 0,
    "a number of at least 0 (0.02 means 2%)",
  );
  const maxRuns = pick(
    "maxRuns",
    d.maxRuns,
    (v) => Number.isSafeInteger(v) && (v as number) >= 10,
    "a whole number of at least 10",
  );
  const alpha = pick(
    "alpha",
    d.alpha,
    (v) => isNumber(v) && v > 0 && v < 1,
    "a number between 0 and 1, not including either (0.05 means 95% sure)",
  );
  const timeoutFactor = pick(
    "timeoutFactor",
    d.timeoutFactor,
    (v) => isNumber(v) && v > 0,
    "a number above 0",
  );
  const seed = pick<number | undefined>(
    "seed",
    undefined,
    (v) => Number.isSafeInteger(v),
    "a whole number",
  );
  const aaRepeats = pick(
    "aaRepeats",
    d.aaRepeats,
    (v) => Number.isSafeInteger(v) && (v as number) >= 0,
    "a whole number of at least 0 (0 skips the noise check)",
  );
  const sampleIntervalMs = pick(
    "sampleIntervalMs",
    d.sampleIntervalMs,
    (v) => Number.isSafeInteger(v) && (v as number) >= 10,
    "a whole number of milliseconds, at least 10",
  );

  const onFailure = pick<OnFailure>(
    "onFailure",
    d.onFailure,
    (v) => v === "stop" || v === "count",
    '"stop" (a failed run stops the comparison) or "count" (failed runs are counted)',
  );

  const busyCheck = pick<BusyCheck | undefined>(
    "busyCheck",
    undefined,
    (v) => v === "before-and-during" || v === "before",
    '"before-and-during" (skip runs the machine was busy before or during) or "before" ' +
      "(only before; for commands that launch apps or services whose load is part of the run)",
  );

  let rivals: Rival[] | undefined;
  if (raw.rivals !== undefined) {
    const parsed = parseRivals(raw.rivals);
    errors.push(...parsed.errors);
    rivals = parsed.rivals;
  }

  if (errors.length > 0) return { ok: false, errors };
  const config: Config = {
    candidates: candidates as Config["candidates"],
    items,
    metric,
    direction,
    minEffect,
    maxRuns,
    alpha,
    timeoutFactor,
    aaRepeats,
    sampleIntervalMs,
    onFailure,
  };
  if (busyCheck !== undefined) config.busyCheck = busyCheck;
  if (seed !== undefined) config.seed = seed;
  if (setup) config.setup = setup;
  if (teardown) config.teardown = teardown;
  if (rivals !== undefined) config.rivals = rivals;
  return { ok: true, config };
}

function readJson(path: string): { ok: true; raw: unknown } | { ok: false; errors: string[] } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as { code?: string }).code ?? String(error);
    return { ok: false, errors: [`${path}: cannot read the file (${code})`] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      errors: [`${path}: expected valid JSON, got a parse error (${(error as Error).message})`],
    };
  }
  return { ok: true, raw };
}

export function loadConfig(path: string): ConfigResult {
  const read = readJson(path);
  return read.ok ? parseConfig(read.raw) : read;
}

export type BenchConfigResult =
  | { ok: true; kind: "command"; config: Config; overrides: string[] }
  | { ok: true; kind: "agent"; config: AgentConfig }
  | { ok: false; errors: string[] };

// Either kind of config: `"kind": "agent"` compares coding agents, no kind compares commands.
export function loadBenchConfig(
  path: string,
  opts: { connectors?: Registry<AgentConnector> } = {},
): BenchConfigResult {
  const read = readJson(path);
  if (!read.ok) return read;
  const raw = read.raw;
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && "kind" in raw) {
    const kind = (raw as Record<string, unknown>).kind;
    if (kind !== "agent") {
      return {
        ok: false,
        errors: [
          `kind: expected "agent" (or no kind for a command config), got ${JSON.stringify(kind)}`,
        ],
      };
    }
    const r = parseAgentConfig(raw as Record<string, unknown>, {
      baseDir: dirname(path),
      connectors: opts.connectors ?? agentConnectors,
    });
    return r.ok ? { ok: true, kind: "agent", config: r.config } : r;
  }
  const r = parseConfig(raw);
  return r.ok ? { ok: true, kind: "command", config: r.config, overrides: overrideNotes(raw) } : r;
}

// Reads the raw file: the parsed config has timeoutFactor filled in even when nobody set it.
export function overrideNotes(raw: unknown): string[] {
  if (!isObject(raw)) return [];
  const notes: string[] = [];
  if (raw.busyCheck !== undefined) {
    notes.push(
      `busyCheck ${show(raw.busyCheck)} in the config overrides the automatic choice of when to check for a busy machine; delete it to return to automatic. "before" is still right for commands that launch apps with helper processes outside their own process tree.`,
    );
  }
  if (raw.timeoutFactor !== undefined) {
    notes.push(
      `timeoutFactor ${show(raw.timeoutFactor)} in the config overrides the automatic factor for time limits; delete it to return to automatic.`,
    );
  }
  return notes;
}

export function benchConfigHash(
  loaded: { kind: "command"; config: Config } | { kind: "agent"; config: AgentConfig },
): string {
  return loaded.kind === "agent" ? agentConfigHash(loaded.config) : configHash(loaded.config);
}

const copyStep = (s: Step): Step => ({ command: s.command, args: [...s.args] });

// Rivals are left out so adding them never changes the hash. Fixed key order with every default filled in, so equal configs hash equally however they're written.
// Newer keys are added only when set (onFailure only when not the default), so older configs keep their hash.
export function normaliseConfig(config: Config): Config {
  const out = {
    candidates: config.candidates.map((c) => {
      const n: Candidate = { name: c.name, command: c.command, args: [...c.args] };
      if (c.before) n.before = copyStep(c.before);
      if (c.after) n.after = copyStep(c.after);
      if (c.version) n.version = { ...copyStep(c.version), contains: c.version.contains };
      return n;
    }) as Config["candidates"],
    items: [...config.items],
    metric: config.metric,
    direction: config.direction,
    minEffect: config.minEffect,
    maxRuns: config.maxRuns,
    alpha: config.alpha,
    timeoutFactor: config.timeoutFactor,
    aaRepeats: config.aaRepeats,
    sampleIntervalMs: config.sampleIntervalMs,
  } as Config;
  if (config.seed !== undefined) out.seed = config.seed;
  if (config.onFailure === "count") out.onFailure = "count";
  if (config.busyCheck === "before") out.busyCheck = "before";
  if (config.setup) out.setup = copyStep(config.setup);
  if (config.teardown) out.teardown = copyStep(config.teardown);
  return out;
}

export function configHash(config: Config): string {
  return createHash("sha256")
    .update(JSON.stringify(normaliseConfig(config)))
    .digest("hex");
}
