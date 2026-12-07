// `bench criteria [profile.json]`: one plain-words card per criterion, grouped by priority,
// with the latest measured value from .gg/history.jsonl.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { APPROVED_FILES } from "../connect/detect.ts";
import { ALL_BASELINE, AGENT_NATIVE_CRITERIA } from "../core/baseline-criteria.ts";
import {
  buildCriteria,
  flagsFor,
  parseProfile,
  PRIORITIES,
  type Criterion,
  type Flag,
  type TargetSource,
} from "../core/criteria.ts";
import { benchConfigHash, loadBenchConfig } from "./config.ts";
import { readHistory, type HistoryLine } from "./run.ts";

export const DEFAULT_PROFILE = "criteria.json";
// With no path: criteria.json in cwd first, then the approved detect draft.
export const PROFILE_LOOKUP = [
  DEFAULT_PROFILE,
  ...APPROVED_FILES.filter((f) => f !== DEFAULT_PROFILE),
];

export type CriteriaOptions = {
  // The profile file as typed; undefined means the first of PROFILE_LOOKUP in cwd, or the baseline alone.
  path?: string;
  cwd: string;
  // Folder holding .gg/history.jsonl.
  root: string;
};
export type CriteriaResult =
  | { ok: true; text: string }
  | { ok: false; label: string; errors: string[] };

// A criterion as printed: its latest measured line, or the reason its check config cannot be read.
export type Card = {
  criterion: Criterion;
  measured: HistoryLine | null;
  checkProblem: string | null;
};

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function executeCriteria(opts: CriteriaOptions): CriteriaResult {
  const label =
    opts.path ?? PROFILE_LOOKUP.find((f) => existsSync(resolve(opts.cwd, f))) ?? DEFAULT_PROFILE;
  const file = resolve(opts.cwd, label);
  let raw: unknown = {};
  let header: string;
  if (opts.path === undefined && !existsSync(file)) {
    header = `No ${PROFILE_LOOKUP.join(" or ")} here; showing the baseline only.`;
  } else {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      return { ok: false, label, errors: [`cannot read the file (${message(e)})`] };
    }
    try {
      raw = JSON.parse(text);
    } catch (e) {
      return {
        ok: false,
        label,
        errors: [`expected valid JSON, got a parse error (${message(e)})`],
      };
    }
    header = `Criteria from ${label}.`;
  }
  const { profile, errors } = parseProfile(
    raw,
    ALL_BASELINE.map((c) => c.id),
    AGENT_NATIVE_CRITERIA.map((c) => c.id),
  );
  if (errors.length > 0) return { ok: false, label, errors };

  const base = dirname(file);
  const history = readHistory(opts.root);
  const cards = buildCriteria(ALL_BASELINE, profile).map((criterion): Card => {
    const check = criterion.check;
    if (check === undefined || !("config" in check)) {
      return { criterion, measured: null, checkProblem: null };
    }
    const loaded = loadBenchConfig(resolve(base, check.config));
    if (!loaded.ok) {
      return { criterion, measured: null, checkProblem: loaded.errors.join("; ") };
    }
    return { criterion, measured: latest(history, benchConfigHash(loaded)), checkProblem: null };
  });
  return { ok: true, text: formatCards(header, cards) };
}

export function latest(history: readonly HistoryLine[], hash: string): HistoryLine | null {
  let best: HistoryLine | null = null;
  for (const line of history) {
    if (line.configHash !== hash) continue;
    if (best === null || Date.parse(line.date) >= Date.parse(best.date)) best = line;
  }
  return best;
}

const SOURCE_WORDS: Record<TargetSource["kind"], string> = {
  rival: "rival",
  "own-best": "your own best",
  standard: "standard",
};

const FLAG_WORDS: Record<Flag, string> = {
  "needs reason": "needs reason (say why it matters here, then remove needsReason)",
  wish: "wish (no check measures it yet)",
  "unsourced target": "unsourced target (say where the target comes from)",
};

const indent = (text: string, pad: string): string => text.split(/\r?\n/).join(`\n${pad}`);

function now(card: Card): string {
  const { measured, criterion } = card;
  if (measured) {
    const when = [`measured ${measured.date.slice(0, 10)}`];
    if (measured.commit) when.push(`commit ${measured.commit.slice(0, 7)}`);
    return `${measured.verdict.text} (${when.join(", ")})`;
  }
  const current = criterion.current;
  if (current) {
    const when = current.measuredAt ? `, measured ${current.measuredAt}` : "";
    return `${current.value} (entered by hand${when})`;
  }
  return "not measured yet";
}

function formatCard(card: Card): string[] {
  const c = card.criterion;
  const pad = "      ";
  const lines = [`  ${c.id} (${c.group})`, `    ${indent(c.what, pad)}`];
  lines.push(`    Why: ${c.why ?? "not given yet"}`);
  if (c.check === undefined) lines.push("    Measured by: nothing yet");
  else if ("config" in c.check) lines.push(`    Measured by: bench run ${c.check.config}`);
  else lines.push(`    Measured by: ${c.check.command}`);
  if (c.how) lines.push(`    How: ${c.how}`);
  if (c.target === undefined) {
    lines.push("    Target: not set: take one from a rival, your own best, or a named standard");
  } else if (c.targetSource) {
    lines.push(
      `    Target: ${c.target} (source: ${SOURCE_WORDS[c.targetSource.kind]}, ${c.targetSource.name})`,
    );
  } else {
    lines.push(`    Target: ${c.target} (no source given)`);
  }
  lines.push(`    Now: ${indent(now(card), pad)}`);
  if (c.looksLike) {
    lines.push("    Looks like:");
    lines.push(`      Rust: ${c.looksLike.rust}`);
    lines.push(`      TypeScript: ${c.looksLike.typescript}`);
    lines.push(`      Python: ${c.looksLike.python}`);
  }
  if (c.note) lines.push(`    Note: ${indent(c.note, pad)}`);
  const flags: string[] = flagsFor(c).map((f) => FLAG_WORDS[f]);
  if (card.checkProblem) flags.push(`check config cannot be loaded: ${card.checkProblem}`);
  if (flags.length > 0) lines.push(`    Flags: ${flags.join("; ")}`);
  return lines;
}

export function formatCards(header: string, cards: readonly Card[]): string {
  const out = [header];
  const applying = cards.filter((c) => c.criterion.applies);
  for (const priority of PRIORITIES) {
    const group = applying.filter((c) => c.criterion.priority === priority);
    if (group.length === 0) continue;
    out.push("", priority.toUpperCase());
    for (const card of group) out.push("", ...formatCard(card));
  }
  const skipped = cards.filter((c) => !c.criterion.applies);
  if (skipped.length > 0) {
    out.push("", "DOES NOT APPLY", "");
    for (const { criterion } of skipped) out.push(`  ${criterion.id}: ${criterion.reason ?? ""}`);
  }
  const counts = new Map<string, number>();
  const bump = (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const card of applying) {
    for (const f of flagsFor(card.criterion)) bump(f);
    if (card.checkProblem) bump("check config cannot be loaded");
  }
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  out.push("");
  if (total === 0) out.push("No flags.");
  else {
    const parts = [...counts].map(([name, n]) => `${n} ${name}`);
    out.push(`${total} flag${total === 1 ? "" : "s"}: ${parts.join(", ")}.`);
  }
  return out.join("\n");
}
