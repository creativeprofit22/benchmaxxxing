// bench loop's keep-or-undo rule: cheap checks first, then a tuning win the held-out items confirm.
// At a tie the smaller diff wins (the simplicity rule from karpathy/autoresearch; idea only).

export type BenchCategory = "win" | "loss" | "even" | "max-reached" | "too-noisy" | "failed";

export type AttemptReason =
  | "win"
  | "simpler"
  | "overfit"
  | "loss"
  | "pruned"
  | "even"
  | "no-verdict"
  | "tests-failed"
  | "outside-editable"
  | "tampered"
  | "no-change"
  | "agent-error"
  | "setup-failed";

export type AttemptVerdict = "kept" | "discarded" | "overfit";

export type DiffSize = { added: number; deleted: number };

export type AttemptFacts = {
  agentOk: boolean;
  filesChanged: number;
  outsideEditable: readonly string[];
  tampered: readonly string[];
  // null: not run because an earlier check failed.
  testsPassed: boolean | null;
  diff: DiffSize;
  tuning?: { category: BenchCategory; pruned?: string };
  heldOut?: { category: BenchCategory };
};

export type AttemptDecision = { verdict: AttemptVerdict; reason: AttemptReason };

// Smaller means the change removes more lines than it adds.
export const isSimpler = (diff: DiffSize): boolean => diff.deleted > diff.added;

// The held-out items are only worth running when the tuning result could still be kept.
export function needsHeldOut(tuning: BenchCategory, diff: DiffSize, pruned?: string): boolean {
  if (pruned !== undefined) return false;
  return tuning === "win" || (tuning === "even" && isSimpler(diff));
}

const discard = (reason: AttemptReason): AttemptDecision => ({ verdict: "discarded", reason });

export function decideAttempt(f: AttemptFacts): AttemptDecision {
  if (!f.agentOk) return discard("agent-error");
  if (f.filesChanged === 0) return discard("no-change");
  if (f.outsideEditable.length > 0) return discard("outside-editable");
  if (f.tampered.length > 0) return discard("tampered");
  if (f.testsPassed !== true) return discard("tests-failed");
  const t = f.tuning;
  if (!t) return discard("no-verdict");
  if (t.pruned !== undefined) return discard("pruned");
  if (t.category === "loss") return discard("loss");
  const held = f.heldOut?.category;
  if (t.category === "win") {
    if (held === "win") return { verdict: "kept", reason: "win" };
    return { verdict: "overfit", reason: "overfit" };
  }
  if (t.category === "even") {
    if (!isSimpler(f.diff)) return discard("even");
    if (held === "win" || held === "even" || held === "max-reached") {
      return { verdict: "kept", reason: "simpler" };
    }
    return discard(held === "loss" ? "loss" : "no-verdict");
  }
  return discard("no-verdict");
}
