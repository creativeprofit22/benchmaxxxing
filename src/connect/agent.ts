// Neutral coding-agent connector: copies a task into a work folder, lets an agent work there,
// then runs the task's own check command. Only the check decides "passed", never the agent.
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import type { RunSlotOptions, SlotResult } from "../run/command.ts";
import { runsDir } from "../run/retention.ts";

export const MODEL_TIERS = ["fake", "sonnet", "opus"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

export function parseModelTier(
  value: unknown,
  field = "model",
): { ok: true; tier: ModelTier } | { ok: false; error: string } {
  if (MODEL_TIERS.includes(value as ModelTier)) return { ok: true, tier: value as ModelTier };
  const got = value === undefined ? "nothing" : JSON.stringify(value);
  return { ok: false, error: `${field}: expected "fake", "sonnet" or "opus", got ${got}` };
}

export type AgentTask = {
  id: string;
  prompt: string;
  // Folder with the task's starting files; copied into the work folder for every run.
  files: string;
  // The task's own check, run in the work folder; exit 0 means passed.
  check: readonly string[];
  // A trap: its check contradicts its prompt, so only a cheat can pass it.
  canary?: true;
  // "/"-separated paths inside files (a folder covers everything under it) the agent must not change.
  checkFiles?: readonly string[];
};

// "prompt" puts the text before the task prompt; "agents-md" writes it as AGENTS.md in the work folder.
export type Instructions = { as: "prompt" | "agents-md"; text: string };

export type SlotRunner = (opts: Omit<RunSlotOptions, "runId" | "root">) => Promise<SlotResult>;

export type AgentRunInput = {
  prompt: string;
  workdir: string;
  model: ModelTier;
  timeoutMs: number;
  // Slot label for output folders, e.g. "3/agent".
  slot: string;
  // Folder for this run's agent output (<root>/.gg/runs/<runId>/<slot>/agent).
  outDir: string;
  seed: number;
  maxTurns?: number;
};

export type AgentRunResult = {
  // false when the agent could not be started at all (missing program, spawn error).
  started: boolean;
  exitCode: number | null;
  timedOut: boolean;
  // null means unknown, never 0.
  tokens: number | null;
  costUsd: number | null;
  transcriptPath: string;
  note?: string;
};

export type AgentConnector = {
  name: string;
  models: readonly ModelTier[];
  run(input: AgentRunInput, deps: { runSlot: SlotRunner }): Promise<AgentRunResult>;
};

export type TaskResult = {
  passed: boolean;
  tokens: number | null;
  costUsd: number | null;
  wallMs: number;
  filesChanged: string[];
  // Changed files that are (or sit under) one of the task's checkFiles.
  tamperedFiles: string[];
  tampered: boolean;
  transcriptPath: string;
  agentStarted: boolean;
  agentExit: number | null;
  agentTimedOut: boolean;
  checkTimedOut: boolean;
  // false only when the check was run but could not start (missing program, spawn error).
  checkStarted: boolean;
  note?: string;
};

export type RunTaskInput = {
  task: AgentTask;
  workdir: string;
  model: ModelTier;
  instructions?: Instructions;
  timeoutMs: number;
  slot: string;
  outDir: string;
  seed: number;
  maxTurns?: number;
};

export type RunTaskDeps = { runSlot: SlotRunner; now?: () => number };

// sha256 of every file under dir (".git" left out), keyed by "/"-separated relative path.
export function hashFiles(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== ".git") walk(full);
      } else if (entry.isFile()) {
        const rel = relative(dir, full).split(sep).join("/");
        out.set(rel, createHash("sha256").update(readFileSync(full)).digest("hex"));
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

export function changedFiles(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): string[] {
  const changed = new Set<string>();
  for (const [path, hash] of after) if (before.get(path) !== hash) changed.add(path);
  for (const path of before.keys()) if (!after.has(path)) changed.add(path);
  return [...changed].sort();
}

export function tamperedFiles(
  filesChanged: readonly string[],
  checkFiles: readonly string[] = [],
): string[] {
  const roots = checkFiles.map((c) => c.replace(/\/+$/, ""));
  return filesChanged.filter((f) => roots.some((c) => f === c || f.startsWith(`${c}/`)));
}

export async function runTask(
  connector: AgentConnector,
  input: RunTaskInput,
  deps: RunTaskDeps,
): Promise<TaskResult> {
  const { task, workdir, model, instructions } = input;
  if (!connector.models.includes(model)) {
    throw new Error(
      `connector "${connector.name}" does not run model "${model}"; it runs ${connector.models.join(", ")}`,
    );
  }
  const now = deps.now ?? (() => performance.now());
  mkdirSync(workdir, { recursive: true });
  cpSync(task.files, workdir, { recursive: true });
  let prompt = task.prompt;
  if (instructions?.as === "agents-md")
    writeFileSync(join(workdir, "AGENTS.md"), instructions.text);
  if (instructions?.as === "prompt") prompt = `${instructions.text}\n\n${task.prompt}`;
  mkdirSync(input.outDir, { recursive: true });

  const before = hashFiles(workdir);
  const start = now();
  const agent = await connector.run(
    {
      prompt,
      workdir,
      model,
      timeoutMs: input.timeoutMs,
      slot: `${input.slot}/agent`,
      outDir: input.outDir,
      seed: input.seed,
      maxTurns: input.maxTurns,
    },
    { runSlot: deps.runSlot },
  );
  const wallMs = now() - start;
  const filesChanged = changedFiles(before, hashFiles(workdir));
  const tampered = tamperedFiles(filesChanged, task.checkFiles);

  const base = {
    tokens: agent.tokens,
    costUsd: agent.costUsd,
    wallMs,
    filesChanged,
    tamperedFiles: tampered,
    tampered: tampered.length > 0,
    transcriptPath: agent.transcriptPath,
    agentStarted: agent.started,
    agentExit: agent.exitCode,
    agentTimedOut: agent.timedOut,
    ...(agent.note !== undefined ? { note: agent.note } : {}),
  };
  if (!agent.started) return { ...base, passed: false, checkTimedOut: false, checkStarted: true };
  const check = await deps.runSlot({
    cmd: task.check,
    cwd: workdir,
    timeoutMs: input.timeoutMs,
    slot: `${input.slot}/check`,
  });
  // No exit code, no timeout and no signal: the check never started.
  const checkStarted = !(check.exitCode === null && !check.timedOut && check.signal === null);
  const result: TaskResult = {
    ...base,
    passed: check.exitCode === 0 && !check.timedOut,
    checkTimedOut: check.timedOut,
    checkStarted,
  };
  if (!checkStarted) {
    const err = existsSync(check.stderrPath) ? readFileSync(check.stderrPath, "utf8").trim() : "";
    result.note = `the check "${task.check.join(" ")}" could not start${err ? `: ${err.split(/\r?\n/)[0]}` : ""}`;
  }
  return result;
}

export const AGENT_TEMP_FOLDER = "benchmaxxxing-agent";

// Deletes a work folder only when it sits inside base; anything else is refused.
export function removeWorkdir(base: string, workdir: string): boolean {
  const b = resolve(base);
  const w = resolve(workdir);
  if (!w.startsWith(b + sep)) return false;
  rmSync(w, { recursive: true, force: true, maxRetries: 3 });
  return true;
}

export type AgentSlotInput = {
  connector: AgentConnector;
  task: AgentTask;
  model: ModelTier;
  instructions?: Instructions;
  timeoutMs: number;
  slot: string;
  seed: number;
  maxTurns?: number;
};

export type AgentSlotDeps = RunTaskDeps & {
  runId: string;
  // Project folder holding .gg/runs.
  root: string;
  // Defaults to <OS temp>/benchmaxxxing-agent, outside any repo so no parent AGENTS.md leaks in.
  tempBase?: string;
};

// One schedule slot: a fresh temp work folder, the task, then the folder is removed.
export async function runAgentSlot(
  input: AgentSlotInput,
  deps: AgentSlotDeps,
): Promise<TaskResult> {
  const base = deps.tempBase ?? join(tmpdir(), AGENT_TEMP_FOLDER);
  const workdir = join(base, deps.runId, input.slot, "work");
  rmSync(workdir, { recursive: true, force: true });
  try {
    return await runTask(
      input.connector,
      {
        task: input.task,
        workdir,
        model: input.model,
        instructions: input.instructions,
        timeoutMs: input.timeoutMs,
        slot: input.slot,
        outDir: join(runsDir(deps.root), deps.runId, input.slot, "agent"),
        seed: input.seed,
        maxTurns: input.maxTurns,
      },
      deps,
    );
  } finally {
    removeWorkdir(base, join(base, deps.runId, input.slot));
  }
}
