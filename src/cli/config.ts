// Reads and checks a `bench run` config by hand: every problem names the field and what it expects.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentConnector } from "../connect/agent.ts";
import { agentConnectors } from "../connect/connectors.ts";
import type { Registry } from "../contract/registry.ts";
import { parseRivals, type Rival } from "../core/rivals.ts";
import { agentConfigHash, parseAgentConfig, type AgentConfig } from "./agent-config.ts";
import type { Metric } from "../run/command.ts";

export type { Metric, Rival };

export type Direction = "lower" | "higher";
export const METRICS: readonly Metric[] = ["wallMs", "cpuMs", "peakMemoryBytes"];
// cwd is set only by code (bench loop runs each side in its own worktree), never read from a file.
export type Candidate = { name: string; command: string; args: string[]; cwd?: string };
export type Config = {
  // Exactly two; the first is the baseline "A".
  candidates: [Candidate, Candidate];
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
  "rivals",
];
const CANDIDATE_FIELDS = ["name", "command", "args"];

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

  const candidates: Candidate[] = [];
  const rc = raw.candidates;
  if (!Array.isArray(rc) || rc.length !== 2) {
    bad("candidates", "a list of exactly 2 candidates, baseline first", rc);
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
      if (isText(c.name) && isText(c.command) && Array.isArray(args)) {
        candidates.push({ name: c.name, command: c.command, args: [...(args as string[])] });
      }
    });
    if (candidates.length === 2 && candidates[0]!.name === candidates[1]!.name) {
      bad("candidates[1].name", "a name different from candidates[0].name", candidates[1]!.name);
    }
  }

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
    (v) => v === "wall-time" || METRICS.includes(v as Metric),
    '"wallMs", "cpuMs" or "peakMemoryBytes"',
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

  let rivals: Rival[] | undefined;
  if (raw.rivals !== undefined) {
    const parsed = parseRivals(raw.rivals);
    errors.push(...parsed.errors);
    rivals = parsed.rivals;
  }

  if (errors.length > 0) return { ok: false, errors };
  const config: Config = {
    candidates: candidates as [Candidate, Candidate],
    items,
    metric,
    direction,
    minEffect,
    maxRuns,
    alpha,
    timeoutFactor,
    aaRepeats,
    sampleIntervalMs,
  };
  if (seed !== undefined) config.seed = seed;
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
  | { ok: true; kind: "command"; config: Config }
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
  return r.ok ? { ok: true, kind: "command", config: r.config } : r;
}

export function benchConfigHash(
  loaded: { kind: "command"; config: Config } | { kind: "agent"; config: AgentConfig },
): string {
  return loaded.kind === "agent" ? agentConfigHash(loaded.config) : configHash(loaded.config);
}

// Rivals are left out so adding them never changes the hash. Fixed key order with every default filled in, so equal configs hash equally however they're written.
export function normaliseConfig(config: Config): Config {
  const out: Config = {
    candidates: config.candidates.map((c) => ({
      name: c.name,
      command: c.command,
      args: [...c.args],
    })) as [Candidate, Candidate],
    items: [...config.items],
    metric: config.metric,
    direction: config.direction,
    minEffect: config.minEffect,
    maxRuns: config.maxRuns,
    alpha: config.alpha,
    timeoutFactor: config.timeoutFactor,
    aaRepeats: config.aaRepeats,
    sampleIntervalMs: config.sampleIntervalMs,
  };
  if (config.seed !== undefined) out.seed = config.seed;
  return out;
}

export function configHash(config: Config): string {
  return createHash("sha256")
    .update(JSON.stringify(normaliseConfig(config)))
    .digest("hex");
}
