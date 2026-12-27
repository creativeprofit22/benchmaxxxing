// Reads and checks a `bench loop` config by hand: every problem names the field and what it expects.
// Paths are relative to the loop config; the bench config must be a command config.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { parseModelTier, type AgentConnector, type ModelTier } from "../connect/agent.ts";
import type { Registry } from "../contract/registry.ts";
import { loadBenchConfig, type Config } from "./config.ts";

export type LoopConfig = {
  // Absolute path of the repo the loop improves.
  target: string;
  goal: string;
  editable: string[];
  checkFiles: string[];
  test: string[];
  rerunFailedCommand?: string[];
  setup?: string[];
  // Absolute path of the bench config, and that config.
  bench: string;
  benchConfig: Config;
  // One plain note per automatic behaviour the bench config file overrides.
  benchOverrides: string[];
  tuning: string[];
  heldOut: string[];
  agent: { connector: string; model: ModelTier; maxTurns?: number; timeoutMinutes: number };
  maxAttempts: number;
  testTimeoutMinutes: number;
  prune?: { minTasks?: number; pThreshold?: number };
  seed?: number;
};
export type LoopConfigResult = { ok: true; config: LoopConfig } | { ok: false; errors: string[] };

export const LOOP_DEFAULTS = Object.freeze({ agentTimeoutMinutes: 30, testTimeoutMinutes: 10 });

const FIELDS = [
  "target",
  "goal",
  "editable",
  "checkFiles",
  "test",
  "rerunFailedCommand",
  "setup",
  "bench",
  "heldOut",
  "agent",
  "maxAttempts",
  "testTimeoutMinutes",
  "prune",
  "seed",
];
const COMMAND_FIELDS = ["command", "args"];
const AGENT_FIELDS = ["connector", "model", "maxTurns", "timeoutMinutes"];
const PRUNE_FIELDS = ["minTasks", "pThreshold"];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const show = (v: unknown): string => (v === undefined ? "nothing" : JSON.stringify(v));
const isWhole = (v: unknown, min: number) => Number.isSafeInteger(v) && (v as number) >= min;
const isMinutes = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;

// "/"-separated parts of a relative path with no "..", or null when it isn't one.
function relativeParts(p: unknown): string[] | null {
  if (!isText(p) || isAbsolute(p) || /^[a-zA-Z]:/.test(p)) return null;
  const parts = p.split(/[\\/]/).filter((x) => x !== "" && x !== ".");
  return parts.length === 0 || parts.includes("..") ? null : parts;
}

export function parseLoopConfig(
  raw: unknown,
  opts: { baseDir: string; connectors: Registry<AgentConnector> },
): LoopConfigResult {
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
  const at = (p: string) => resolve(opts.baseDir, p);

  let target = "";
  if (!isText(raw.target)) bad("target", "a repo folder, relative to the loop config", raw.target);
  else if (!existsSync(at(raw.target)) || !statSync(at(raw.target)).isDirectory()) {
    errors.push(`target: no such folder "${raw.target}"`);
  } else target = at(raw.target);

  const goal = isText(raw.goal) ? raw.goal : "";
  if (!goal) bad("goal", "a non-empty string telling the agent what to improve", raw.goal);

  const editable: string[] = [];
  if (!Array.isArray(raw.editable) || raw.editable.length === 0) {
    bad("editable", 'a non-empty list of path globs like "src/**/*.ts"', raw.editable);
  } else {
    raw.editable.forEach((g: unknown, i) => {
      if (!isText(g) || g.startsWith("/") || /^[a-zA-Z]:/.test(g) || g.split("/").includes("..")) {
        bad(`editable[${i}]`, 'a relative glob with no ".."', g);
      } else editable.push(g);
    });
  }

  const checkFiles: string[] = [];
  if (raw.checkFiles !== undefined) {
    if (!Array.isArray(raw.checkFiles)) {
      bad(
        "checkFiles",
        "a list of paths inside the target the agent must not change",
        raw.checkFiles,
      );
    } else {
      raw.checkFiles.forEach((c: unknown, i) => {
        const parts = relativeParts(c);
        if (!parts) bad(`checkFiles[${i}]`, 'a relative path inside the target, with no ".."', c);
        else if (target && !existsSync(resolve(target, ...parts))) {
          errors.push(`checkFiles[${i}]: no such file or folder "${c as string}" in the target`);
        } else checkFiles.push(parts.join("/"));
      });
    }
  }

  const command = (key: string, required: boolean): string[] | undefined => {
    const v = raw[key];
    if (v === undefined) {
      if (required) bad(key, 'an object like {"command": "bun", "args": ["test"]}', v);
      return undefined;
    }
    if (!isObject(v)) {
      bad(key, 'an object like {"command": "bun", "args": ["test"]}', v);
      return undefined;
    }
    unknownKeys(v, COMMAND_FIELDS, `${key}.`);
    const args = v.args ?? [];
    let ok = true;
    if (!isText(v.command)) {
      bad(`${key}.command`, "a non-empty string", v.command);
      ok = false;
    }
    if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
      bad(`${key}.args`, "a list of strings", v.args);
      ok = false;
    }
    return ok ? [v.command as string, ...(args as string[])] : undefined;
  };
  const test = command("test", true);
  const rerunFailedCommand = command("rerunFailedCommand", false);
  const setup = command("setup", false);

  let bench = "";
  let benchConfig: Config | undefined;
  let benchOverrides: string[] = [];
  if (!isText(raw.bench)) {
    bad("bench", "a bench run config path, relative to the loop config", raw.bench);
  } else {
    bench = at(raw.bench);
    const loaded = loadBenchConfig(bench, { connectors: opts.connectors });
    if (!loaded.ok) for (const e of loaded.errors) errors.push(`bench (${raw.bench}): ${e}`);
    else if (loaded.kind === "agent") {
      errors.push(`bench: "${raw.bench}" is an agent config; the loop needs a command config`);
    } else {
      benchConfig = loaded.config;
      benchOverrides = loaded.overrides;
      // The loop runs the bench config's first command on both sides with its own setup and
      // keeps going on any failure, so these bench run features have no place here.
      const refused: string[] = [];
      if (benchConfig.onFailure === "count") refused.push('"onFailure": "count"');
      if (benchConfig.setup) refused.push('"setup"');
      if (benchConfig.teardown) refused.push('"teardown"');
      if (benchConfig.candidates.some((c) => c.version))
        refused.push('a candidate "version" check');
      if (refused.length > 0) {
        errors.push(
          `bench: "${raw.bench}" uses ${refused.join(", ")}, which bench loop does not support; ` +
            "remove them from the bench config (use the loop config's own setup to prepare each worktree)",
        );
      }
    }
  }

  const heldOut: string[] = [];
  if (!Array.isArray(raw.heldOut) || raw.heldOut.length === 0) {
    bad("heldOut", "a non-empty list of item names from the bench config", raw.heldOut);
  } else {
    raw.heldOut.forEach((h: unknown, i) => {
      if (!isText(h)) bad(`heldOut[${i}]`, "a non-empty string", h);
      else if (heldOut.includes(h)) bad(`heldOut[${i}]`, "each item only once", h);
      else if (benchConfig && !benchConfig.items.includes(h)) {
        bad(
          `heldOut[${i}]`,
          `one of the bench config's items (${benchConfig.items.join(", ")})`,
          h,
        );
      } else heldOut.push(h);
    });
  }
  const tuning = benchConfig ? benchConfig.items.filter((i) => !heldOut.includes(i)) : [];
  if (benchConfig && heldOut.length > 0 && tuning.length === 0) {
    errors.push("heldOut: leaves no tuning items; keep at least one bench item out of heldOut");
  }

  let agent: LoopConfig["agent"] | undefined;
  const ra = raw.agent;
  if (!isObject(ra)) {
    bad("agent", 'an object like {"connector": "fake", "model": "fake"}', ra);
  } else {
    unknownKeys(ra, AGENT_FIELDS, "agent.");
    const names = opts.connectors.names();
    let connector: AgentConnector | undefined;
    if (!isText(ra.connector) || !names.includes(ra.connector)) {
      bad("agent.connector", `one of ${names.map((n) => `"${n}"`).join(", ")}`, ra.connector);
    } else connector = opts.connectors.get(ra.connector);
    const tier = parseModelTier(ra.model, "agent.model");
    if (!tier.ok) errors.push(tier.error);
    else if (connector && !connector.models.includes(tier.tier)) {
      bad(
        "agent.model",
        `a model the "${connector.name}" connector runs (${connector.models.map((m) => `"${m}"`).join(", ")})`,
        tier.tier,
      );
    }
    if (ra.maxTurns !== undefined && !isWhole(ra.maxTurns, 1)) {
      bad("agent.maxTurns", "a whole number of at least 1", ra.maxTurns);
    }
    if (ra.timeoutMinutes !== undefined && !isMinutes(ra.timeoutMinutes)) {
      bad("agent.timeoutMinutes", "a number of minutes above 0", ra.timeoutMinutes);
    }
    if (connector && tier.ok) {
      agent = {
        connector: connector.name,
        model: tier.tier,
        timeoutMinutes:
          (ra.timeoutMinutes as number | undefined) ?? LOOP_DEFAULTS.agentTimeoutMinutes,
      };
      if (ra.maxTurns !== undefined) agent.maxTurns = ra.maxTurns as number;
    }
  }

  if (!isWhole(raw.maxAttempts, 1))
    bad("maxAttempts", "a whole number of at least 1", raw.maxAttempts);
  const testTimeoutMinutes = raw.testTimeoutMinutes ?? LOOP_DEFAULTS.testTimeoutMinutes;
  if (!isMinutes(testTimeoutMinutes)) {
    bad("testTimeoutMinutes", "a number of minutes above 0", raw.testTimeoutMinutes);
  }

  let prune: LoopConfig["prune"];
  if (raw.prune !== undefined) {
    const rp = raw.prune;
    if (!isObject(rp)) bad("prune", 'an object like {"minTasks": 5, "pThreshold": 0.1}', rp);
    else {
      unknownKeys(rp, PRUNE_FIELDS, "prune.");
      prune = {};
      if (rp.minTasks !== undefined) {
        if (!isWhole(rp.minTasks, 1))
          bad("prune.minTasks", "a whole number of at least 1", rp.minTasks);
        else prune.minTasks = rp.minTasks as number;
      }
      if (rp.pThreshold !== undefined) {
        const p = rp.pThreshold;
        if (typeof p !== "number" || !(p >= 0 && p <= 1)) {
          bad("prune.pThreshold", "a number from 0 to 1", p);
        } else prune.pThreshold = p;
      }
    }
  }
  if (raw.seed !== undefined && !Number.isSafeInteger(raw.seed))
    bad("seed", "a whole number", raw.seed);

  if (errors.length > 0 || !test || !benchConfig || !agent) {
    return { ok: false, errors: errors.length > 0 ? errors : ["config: incomplete"] };
  }
  const config: LoopConfig = {
    target,
    goal,
    editable,
    checkFiles,
    test,
    bench,
    benchConfig,
    benchOverrides,
    tuning,
    heldOut,
    agent,
    maxAttempts: raw.maxAttempts as number,
    testTimeoutMinutes: testTimeoutMinutes as number,
  };
  if (rerunFailedCommand) config.rerunFailedCommand = rerunFailedCommand;
  if (setup) config.setup = setup;
  if (prune) config.prune = prune;
  if (raw.seed !== undefined) config.seed = raw.seed as number;
  return { ok: true, config };
}

export function loadLoopConfig(
  path: string,
  opts: { connectors: Registry<AgentConnector> },
): LoopConfigResult {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const code = (error as { code?: string }).code;
    return {
      ok: false,
      errors: [
        code
          ? `${path}: cannot read the file (${code})`
          : `${path}: expected valid JSON, got a parse error (${(error as Error).message})`,
      ],
    };
  }
  return parseLoopConfig(raw, { baseDir: dirname(path), connectors: opts.connectors });
}
