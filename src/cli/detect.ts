// `bench detect [path]`: drafts a criteria profile from a project's own files for an agent to explain and the user to approve.
import { posix } from "node:path";
import {
  buildDraft,
  DRAFT_FILE,
  scanProject,
  writeDraft,
  type DetectFs,
} from "../connect/detect.ts";

export type ExecuteDetectOptions = {
  // The project folder.
  path: string;
  // Shown instead of the full path.
  label: string;
  fs?: DetectFs;
};
export type DetectResult = { ok: boolean; text: string };

export function executeDetect(opts: ExecuteDetectOptions): DetectResult {
  const { facts, problems } = scanProject(opts.path, opts.fs);
  const { draft, errors } = buildDraft(facts);
  if (errors.length > 0) {
    throw new Error(`the draft failed its own checks (a bug): ${errors.join("; ")}`);
  }
  const shown = posix.join(opts.label.replaceAll("\\", "/"), DRAFT_FILE);
  const written = writeDraft(opts.path, draft);
  if (!written.ok) return { ok: false, text: `bench: ${opts.label}: ${written.reason}.` };

  const nBase = Object.keys(draft.baseline).length;
  const nOwn = draft.criteria.length;
  const lines = [
    `Wrote ${shown}: ${nBase} baseline and ${nOwn} project criteri${nOwn === 1 ? "on" : "a"}, all marked needsReason.`,
    "",
  ];
  const found: string[] = [];
  const correctness = draft.baseline.correctness?.check?.command;
  if (correctness) found.push(`  check: ${correctness} -> correctness`);
  for (const c of draft.criteria) {
    if (c.check) found.push(`  check: ${c.check.command} -> ${c.id}`);
  }
  for (const doc of facts.docs) {
    const rivals = doc.rivals.length > 0 ? `rivals ${doc.rivals.join(", ")}` : "no rivals named";
    const n = doc.numbers.length;
    found.push(
      `  doc: ${doc.path} "${doc.title}" (${rivals}; ${n} line${n === 1 ? "" : "s"} with numbers)`,
    );
  }
  for (const h of facts.headings) {
    found.push(`  AGENTS.md heading "${h.heading}" -> ${h.baselineIds.join(", ")}`);
  }
  if (found.length === 0) lines.push("Found nothing beyond the baseline.");
  else lines.push("Found:", ...found);
  if (problems.length > 0) lines.push("", "Skipped:", ...problems.map((p) => `  ${p}`));
  lines.push(
    "",
    "Next:",
    "  1. Fill in why (and a sourced target where one fits) for each entry, then remove its needsReason.",
    `  2. Check it: bench criteria ${shown}`,
    "  3. Approve it once by renaming it to criteria.json in the same folder.",
  );
  return { ok: true, text: lines.join("\n") };
}
