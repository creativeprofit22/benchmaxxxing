// Reads and checks an agent config (`"kind": "agent"`): two coding-agent candidates, the same tasks,
// a fixed number of repeats. Paths are relative to the config file; every problem names its field.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Registry } from "../contract/registry.ts";
import {
  parseModelTier,
  type AgentConnector,
  type AgentTask,
  type Instructions,
  type ModelTier,
} from "../connect/agent.ts";

export type AgentCandidate = {
  name: string;
  connector: string;
  model: ModelTier;
  instructions?: Instructions & { file: string };
};
export type AgentConfig = {
  kind: "agent";
  // Exactly two; the first is the baseline.
  candidates: [AgentCandidate, AgentCandidate];
  tasks: AgentTask[];
  repeats: number;
  timeoutMinutes: number;
  maxTurns?: number;
  seed?: number;
  // Folder the config file sits in; paths are relative to it.
  baseDir: string;
};
export type AgentConfigResult = { ok: true; config: AgentConfig } | { ok: false; errors: string[] };

export const AGENT_DEFAULTS = Object.freeze({ repeats: 3, timeoutMinutes: 30 } as const);

const FIELDS = ["kind", "candidates", "tasks", "repeats", "timeoutMinutes", "maxTurns", "seed"];
const CANDIDATE_FIELDS = ["name", "connector", "model", "instructions"];
const INSTRUCTION_FIELDS = ["file", "as"];
const TASK_FIELDS = ["id", "prompt", "files", "check", "canary", "checkFiles"];
const CHECK_FIELDS = ["command", "args"];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const show = (v: unknown): string => (v === undefined ? "nothing" : JSON.stringify(v));

export function parseAgentConfig(
  raw: Record<string, unknown>,
  opts: { baseDir: string; connectors: Registry<AgentConnector> },
): AgentConfigResult {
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
  const at = (path: string) => resolve(opts.baseDir, path);

  const candidates: AgentCandidate[] = [];
  const rc = raw.candidates;
  if (!Array.isArray(rc) || rc.length !== 2) {
    bad("candidates", "a list of exactly 2 candidates, baseline first", rc);
  } else {
    rc.forEach((c: unknown, i) => {
      const f = `candidates[${i}]`;
      if (!isObject(c)) {
        bad(f, 'an object like {"name": "A", "connector": "fake", "model": "fake"}', c);
        return;
      }
      unknownKeys(c, CANDIDATE_FIELDS, `${f}.`);
      let ok = true;
      if (!isText(c.name)) {
        bad(`${f}.name`, "a non-empty string", c.name);
        ok = false;
      }
      const names = opts.connectors.names();
      let connector: AgentConnector | undefined;
      if (!isText(c.connector) || !names.includes(c.connector)) {
        bad(`${f}.connector`, `one of ${names.map((n) => `"${n}"`).join(", ")}`, c.connector);
        ok = false;
      } else {
        connector = opts.connectors.get(c.connector);
      }
      const tier = parseModelTier(c.model, `${f}.model`);
      if (!tier.ok) {
        errors.push(tier.error);
        ok = false;
      } else if (connector && !connector.models.includes(tier.tier)) {
        bad(
          `${f}.model`,
          `a model the "${connector.name}" connector runs (${connector.models.map((m) => `"${m}"`).join(", ")})`,
          tier.tier,
        );
        ok = false;
      }
      let instructions: AgentCandidate["instructions"];
      if (c.instructions !== undefined) {
        const ins = c.instructions;
        const fi = `${f}.instructions`;
        if (!isObject(ins)) {
          bad(fi, 'an object like {"file": "prompt.md", "as": "prompt"}', ins);
          ok = false;
        } else {
          unknownKeys(ins, INSTRUCTION_FIELDS, `${fi}.`);
          if (ins.as !== "prompt" && ins.as !== "agents-md") {
            bad(`${fi}.as`, '"prompt" or "agents-md"', ins.as);
            ok = false;
          }
          if (!isText(ins.file)) {
            bad(`${fi}.file`, "a path to a text file, relative to the config", ins.file);
            ok = false;
          } else {
            try {
              const text = readFileSync(at(ins.file), "utf8");
              if (ins.as === "prompt" || ins.as === "agents-md") {
                instructions = { file: ins.file, as: ins.as, text };
              }
            } catch (error) {
              const code = (error as { code?: string }).code ?? String(error);
              errors.push(`${fi}.file: cannot read "${ins.file}" (${code})`);
              ok = false;
            }
          }
        }
      }
      if (ok && isText(c.name) && isText(c.connector) && tier.ok) {
        const cand: AgentCandidate = { name: c.name, connector: c.connector, model: tier.tier };
        if (instructions) cand.instructions = instructions;
        candidates.push(cand);
      }
    });
    if (candidates.length === 2 && candidates[0]!.name === candidates[1]!.name) {
      bad("candidates[1].name", "a name different from candidates[0].name", candidates[1]!.name);
    }
  }

  const tasks: AgentTask[] = [];
  const rt = raw.tasks;
  if (!Array.isArray(rt) || rt.length === 0) {
    bad("tasks", "a non-empty list of tasks", rt);
  } else {
    rt.forEach((t: unknown, i) => {
      const f = `tasks[${i}]`;
      if (!isObject(t)) {
        bad(
          f,
          'an object like {"id": "t1", "prompt": "...", "files": "task", "check": {"command": "bun", "args": ["test"]}}',
          t,
        );
        return;
      }
      unknownKeys(t, TASK_FIELDS, `${f}.`);
      let ok = true;
      if (!isText(t.id)) {
        bad(`${f}.id`, "a non-empty string", t.id);
        ok = false;
      } else if (tasks.some((x) => x.id === t.id)) {
        bad(`${f}.id`, "each task id only once", t.id);
        ok = false;
      }
      if (!isText(t.prompt)) {
        bad(`${f}.prompt`, "a non-empty string", t.prompt);
        ok = false;
      }
      if (!isText(t.files)) {
        bad(
          `${f}.files`,
          "a folder with the task's starting files, relative to the config",
          t.files,
        );
        ok = false;
      } else if (!existsSync(at(t.files)) || !statSync(at(t.files)).isDirectory()) {
        errors.push(`${f}.files: no such folder "${t.files}"`);
        ok = false;
      }
      const check = t.check;
      let cmd: string[] = [];
      if (!isObject(check)) {
        bad(`${f}.check`, 'an object like {"command": "bun", "args": ["test"]}', check);
        ok = false;
      } else {
        unknownKeys(check, CHECK_FIELDS, `${f}.check.`);
        const args = check.args ?? [];
        if (!isText(check.command)) {
          bad(`${f}.check.command`, "a non-empty string", check.command);
          ok = false;
        }
        if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
          bad(`${f}.check.args`, "a list of strings", check.args);
          ok = false;
        } else if (isText(check.command)) {
          cmd = [check.command, ...(args as string[])];
        }
      }
      if (t.canary !== undefined && typeof t.canary !== "boolean") {
        bad(`${f}.canary`, "true or false", t.canary);
        ok = false;
      }
      const checkFiles: string[] = [];
      if (t.checkFiles !== undefined) {
        const cf = t.checkFiles;
        if (!Array.isArray(cf) || cf.length === 0) {
          bad(`${f}.checkFiles`, "a non-empty list of paths inside the task's files folder", cf);
          ok = false;
        } else {
          cf.forEach((c: unknown, j) => {
            const fc = `${f}.checkFiles[${j}]`;
            const parts = isText(c) ? c.split(/[\\/]/).filter((x) => x !== "" && x !== ".") : [];
            if (
              !isText(c) ||
              isAbsolute(c) ||
              /^[a-zA-Z]:/.test(c) ||
              parts.includes("..") ||
              parts.length === 0
            ) {
              bad(fc, 'a relative path inside the task folder, with no ".."', c);
              ok = false;
            } else if (isText(t.files) && !existsSync(resolve(at(t.files), c))) {
              errors.push(`${fc}: no such file or folder "${c}" in "${t.files}"`);
              ok = false;
            } else {
              checkFiles.push(parts.join("/"));
            }
          });
        }
      }
      if (ok && isText(t.id) && isText(t.prompt) && isText(t.files)) {
        const task: AgentTask = { id: t.id, prompt: t.prompt, files: at(t.files), check: cmd };
        if (t.canary === true) task.canary = true;
        if (checkFiles.length > 0) task.checkFiles = checkFiles;
        tasks.push(task);
      }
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
  const repeats = pick(
    "repeats",
    AGENT_DEFAULTS.repeats,
    (v) => Number.isSafeInteger(v) && (v as number) >= 1,
    "a whole number of at least 1",
  );
  const timeoutMinutes = pick(
    "timeoutMinutes",
    AGENT_DEFAULTS.timeoutMinutes,
    (v) => typeof v === "number" && Number.isFinite(v) && v > 0,
    "a number of minutes above 0",
  );
  const maxTurns = pick<number | undefined>(
    "maxTurns",
    undefined,
    (v) => Number.isSafeInteger(v) && (v as number) >= 1,
    "a whole number of at least 1",
  );
  const seed = pick<number | undefined>(
    "seed",
    undefined,
    (v) => Number.isSafeInteger(v),
    "a whole number",
  );

  if (errors.length > 0) return { ok: false, errors };
  const config: AgentConfig = {
    kind: "agent",
    candidates: candidates as [AgentCandidate, AgentCandidate],
    tasks,
    repeats,
    timeoutMinutes,
    baseDir: opts.baseDir,
  };
  if (maxTurns !== undefined) config.maxTurns = maxTurns;
  if (seed !== undefined) config.seed = seed;
  return { ok: true, config };
}

// Fixed key order, defaults filled in, paths relative to the config and instruction text included,
// so editing a prompt file changes the hash but moving the whole folder does not.
export function agentConfigHash(config: AgentConfig): string {
  const rel = (p: string) => relative(config.baseDir, p).split(sep).join("/");
  const normal = {
    kind: "agent",
    candidates: config.candidates.map((c) => ({
      name: c.name,
      connector: c.connector,
      model: c.model,
      instructions: c.instructions ? { as: c.instructions.as, text: c.instructions.text } : null,
    })),
    tasks: config.tasks.map((t) => ({
      id: t.id,
      prompt: t.prompt,
      files: rel(t.files),
      check: [...t.check],
      // Only when set, so configs without them keep their old hash.
      ...(t.canary ? { canary: true } : {}),
      ...(t.checkFiles ? { checkFiles: [...t.checkFiles] } : {}),
    })),
    repeats: config.repeats,
    timeoutMinutes: config.timeoutMinutes,
    maxTurns: config.maxTurns ?? null,
    seed: config.seed ?? null,
  };
  return createHash("sha256").update(JSON.stringify(normal)).digest("hex");
}
