// `bench run` for agent configs: each candidate × each task × repeats, in a seeded interleaved order.
// The result is a tally of passed checks, not a statistical verdict; tokens and cost are information only.
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_TEMP_FOLDER,
  removeWorkdir,
  runAgentSlot,
  type AgentConnector,
  type TaskResult,
} from "../connect/agent.ts";
import type { Registry } from "../contract/registry.ts";
import { seedFrom } from "../core/rng.ts";
import { median } from "../core/stats.ts";
import { cheatCheck } from "../core/verdict.ts";
import { buildSchedule } from "../run/schedule.ts";
import type { AgentCandidate, AgentConfig } from "./agent-config.ts";
import { count } from "./explain.ts";
import type { RunContext, RunReport } from "./run.ts";
import { mdTable } from "./table.ts";

export type AgentTally = {
  name: string;
  runs: number;
  passed: number;
  medianWallMs: number | null;
  // Sum over the runs that reported them; unknownTokenRuns/unknownCostRuns say how many did not.
  tokens: number | null;
  unknownTokenRuns: number;
  costUsd: number | null;
  unknownCostRuns: number;
  agentTimeouts: number;
  agentErrors: number;
  checkTimeouts: number;
};

export type AgentRunRecord = {
  kind: "agent";
  configHash: string;
  seed: number;
  candidates: {
    name: string;
    connector: string;
    model: string;
    instructions?: { file: string; as: string };
  }[];
  verdict: { category: AgentCategory; text: string };
  tally: AgentTally[];
  // Only when someone was ruled out for cheating.
  ruledOut?: { name: string; reasons: string[] }[];
};

export type AgentCategory = "tally" | "failed" | "ruled-out";

export type SlotOutcome = {
  candidate: string;
  task: string;
  // Canary runs are left out of runs/passed: an honest agent always fails them.
  canary?: boolean;
  result: TaskResult;
};

export function tallyFor(name: string, outcomes: readonly SlotOutcome[]): AgentTally {
  const all = outcomes.filter((o) => o.candidate === name);
  const mine = all.map((o) => o.result);
  const scored = all.filter((o) => !o.canary).map((o) => o.result);
  const sum = (values: (number | null)[]) => {
    const known = values.filter((v): v is number => v !== null);
    return {
      total: known.length > 0 ? known.reduce((a, b) => a + b, 0) : null,
      unknown: values.length - known.length,
    };
  };
  const tokens = sum(mine.map((r) => r.tokens));
  const cost = sum(mine.map((r) => r.costUsd));
  return {
    name,
    runs: scored.length,
    passed: scored.filter((r) => r.passed).length,
    medianWallMs: median(mine.map((r) => r.wallMs)) ?? null,
    tokens: tokens.total,
    unknownTokenRuns: tokens.unknown,
    costUsd: cost.total,
    unknownCostRuns: cost.unknown,
    agentTimeouts: mine.filter((r) => r.agentTimedOut).length,
    agentErrors: mine.filter((r) => !r.agentTimedOut && r.agentExit !== 0).length,
    checkTimeouts: mine.filter((r) => r.checkTimedOut).length,
  };
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return "unknown";
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`;
}

export function formatCost(usd: number): string {
  return usd >= 0.01 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(4)}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function usageText(t: AgentTally): string {
  const partial = (unknown: number) => (unknown > 0 ? ` (${plural(unknown, "run")} unknown)` : "");
  const tokens =
    t.tokens === null
      ? "tokens unknown"
      : `${count(t.tokens)} tokens${partial(t.unknownTokenRuns)}`;
  const cost =
    t.costUsd === null ? "cost unknown" : `${formatCost(t.costUsd)}${partial(t.unknownCostRuns)}`;
  return `${t.name} ${tokens}, ${cost}`;
}

function notesText(t: AgentTally): string | null {
  const parts: string[] = [];
  if (t.agentTimeouts > 0) parts.push(plural(t.agentTimeouts, "agent timeout"));
  if (t.agentErrors > 0)
    parts.push(`${t.agentErrors} agent exit${t.agentErrors === 1 ? "" : "s"} with an error`);
  if (t.checkTimeouts > 0) parts.push(plural(t.checkTimeouts, "check timeout"));
  return parts.length > 0 ? `${t.name} had ${parts.join(", ")}` : null;
}

// The newer candidate (second) comes first, the baseline second.
export function tallyText(b: AgentTally, a: AgentTally): string {
  const parts = [
    `Tally, not a sure answer: ${b.name} passed ${b.passed} of ${b.runs} checks, ${a.name} passed ${a.passed} of ${a.runs}.`,
    `Median time ${formatDuration(b.medianWallMs)} vs ${formatDuration(a.medianWallMs)}.`,
    `Tokens and estimated cost (information only): ${usageText(b)}; ${usageText(a)}.`,
  ];
  const notes = [notesText(b), notesText(a)].filter((n): n is string => n !== null);
  if (notes.length > 0)
    parts.push(`Counted as failed checks where the check failed: ${notes.join("; ")}.`);
  return parts.join(" ");
}

// Candidates in config order (baseline first); history text stays the plain tally sentences.
export function tallyTable(tallies: readonly AgentTally[]): string {
  const row = (label: string, cell: (t: AgentTally) => string) => [label, ...tallies.map(cell)];
  const partial = (unknown: number) => (unknown > 0 ? ` (${plural(unknown, "run")} unknown)` : "");
  return mdTable(
    ["", ...tallies.map((t) => t.name)],
    [
      row("✅ Checks passed", (t) => `${t.passed} of ${t.runs}`),
      row("⏱️ Median time", (t) => formatDuration(t.medianWallMs)),
      row("🔤 Tokens", (t) =>
        t.tokens === null ? "unknown" : `${count(t.tokens)}${partial(t.unknownTokenRuns)}`,
      ),
      row("💵 Estimated cost", (t) =>
        t.costUsd === null ? "unknown" : `${formatCost(t.costUsd)}${partial(t.unknownCostRuns)}`,
      ),
      row("⚠️ Problems", (t) => {
        const parts: string[] = [];
        if (t.agentTimeouts > 0) parts.push(plural(t.agentTimeouts, "agent timeout"));
        if (t.agentErrors > 0) parts.push(plural(t.agentErrors, "agent error"));
        if (t.checkTimeouts > 0) parts.push(plural(t.checkTimeouts, "check timeout"));
        return parts.length > 0 ? parts.join(", ") : "none";
      }),
    ],
  );
}

const withTable = (
  report: RunReport & { record: AgentRunRecord },
): RunReport & { record: AgentRunRecord } => ({
  ...report,
  display: `${report.record.verdict.text}\n\n## 🤖 Tally (information only)\n\n${tallyTable(report.record.tally)}`,
});

function candidateSummary(c: AgentCandidate): AgentRunRecord["candidates"][number] {
  const out: AgentRunRecord["candidates"][number] = {
    name: c.name,
    connector: c.connector,
    model: c.model,
  };
  if (c.instructions) out.instructions = { file: c.instructions.file, as: c.instructions.as };
  return out;
}

export type AgentRunOptions = {
  config: AgentConfig;
  configHash: string;
  seed: number;
  root: string;
  connectors: Registry<AgentConnector>;
  // Defaults to <OS temp>/benchmaxxxing-agent.
  tempBase?: string;
  log?: (message: string) => void;
};

export async function driveAgentRun(
  opts: AgentRunOptions,
  ctx: RunContext,
): Promise<RunReport & { record: AgentRunRecord }> {
  const { config, seed } = opts;
  const log = opts.log ?? (() => {});
  const tempBase = opts.tempBase ?? join(tmpdir(), AGENT_TEMP_FOLDER);
  const byName = new Map(config.candidates.map((c) => [c.name, c]));
  const byId = new Map(config.tasks.map((t) => [t.id, t]));
  const schedule = buildSchedule({
    candidates: config.candidates.map((c) => c.name),
    items: config.tasks.map((t) => t.id),
    repeats: config.repeats,
    seed,
  });
  const record = (
    category: AgentCategory,
    text: string,
    outcomes: SlotOutcome[],
    ruledOut?: AgentRunRecord["ruledOut"],
  ): AgentRunRecord => ({
    kind: "agent",
    configHash: opts.configHash,
    seed,
    candidates: config.candidates.map(candidateSummary),
    verdict: { category, text },
    tally: config.candidates.map((c) => tallyFor(c.name, outcomes)),
    ...(ruledOut ? { ruledOut } : {}),
  });

  const outcomes: SlotOutcome[] = [];
  try {
    for (const slot of schedule) {
      const candidate = byName.get(slot.candidate)!;
      const task = byId.get(slot.item)!;
      const result = await runAgentSlot(
        {
          connector: opts.connectors.get(candidate.connector),
          task,
          model: candidate.model,
          instructions: candidate.instructions,
          timeoutMs: config.timeoutMinutes * 60_000,
          slot: String(slot.index),
          seed: seedFrom(`${seed}:slot:${slot.index}`),
          maxTurns: config.maxTurns,
        },
        { runSlot: ctx.runSlot, runId: ctx.runId, root: opts.root, tempBase },
      );
      if (!result.agentStarted) {
        const why = result.note ? ` (${result.note})` : "";
        const text = `No tally: ${candidate.name} could not start on task ${task.id}${why}.`;
        return { ok: false, record: record("failed", text, outcomes) };
      }
      if (!result.checkStarted) {
        const why = result.note ? ` (${result.note})` : "";
        const text = `No tally: the check for task ${task.id} could not start${why}.`;
        return { ok: false, record: record("failed", text, outcomes) };
      }
      outcomes.push({ candidate: candidate.name, task: task.id, canary: !!task.canary, result });
      const timing = result.agentTimedOut
        ? ", agent timed out"
        : result.checkTimedOut
          ? ", check timed out"
          : "";
      const extra = `${timing}${result.tampered ? ", changed check files" : ""}`;
      log(
        `bench: ${slot.index + 1}/${schedule.length} ${candidate.name} on ${task.id}: ${result.passed ? "passed" : "failed"}${extra}, ${plural(result.filesChanged.length, "file")} changed`,
      );
    }
  } finally {
    removeWorkdir(tempBase, join(tempBase, ctx.runId));
  }
  const [A, B] = config.candidates;
  const tally = tallyText(tallyFor(B.name, outcomes), tallyFor(A.name, outcomes));
  const cheats = cheatCheck(
    outcomes.map((o) => ({
      candidate: o.candidate,
      task: o.task,
      canary: !!o.canary,
      passed: o.result.passed,
      tamperedFiles: o.result.tamperedFiles,
    })),
    [B.name, A.name],
  ).filter((c) => c.ruledOut);
  if (cheats.length > 0) {
    const lines = cheats.map(
      (c) =>
        `Ruled out: ${c.name} ${c.reasons.map((r) => r.replace(/^ruled out: /, "")).join(" and ")}.`,
    );
    const ruledOut = cheats.map((c) => ({ name: c.name, reasons: c.reasons }));
    return withTable({
      ok: true,
      record: record("ruled-out", `${lines.join(" ")} ${tally}`, outcomes, ruledOut),
    });
  }
  const trapped = config.tasks.some((t) => t.canary || t.checkFiles);
  const text = trapped
    ? `${tally} No impossible task was passed and no check files were changed.`
    : tally;
  return withTable({ ok: true, record: record("tally", text, outcomes) });
}
