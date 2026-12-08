import { expect, test } from "bun:test";
import { decideAttempt, isSimpler, needsHeldOut, type AttemptFacts } from "./keep.ts";

const good: AttemptFacts = {
  agentOk: true,
  filesChanged: 1,
  outsideEditable: [],
  tampered: [],
  testsPassed: true,
  diff: { added: 3, deleted: 1 },
  tuning: { category: "win" },
  heldOut: { category: "win" },
};

test("a tuning win confirmed on held-out items is kept", () => {
  expect(decideAttempt(good)).toEqual({ verdict: "kept", reason: "win" });
});

test("a tuning win the held-out items don't confirm is overfit", () => {
  for (const category of ["loss", "even", "max-reached", "too-noisy", "failed"] as const) {
    expect(decideAttempt({ ...good, heldOut: { category } })).toEqual({
      verdict: "overfit",
      reason: "overfit",
    });
  }
  expect(decideAttempt({ ...good, heldOut: undefined }).verdict).toBe("overfit");
});

test("cheap checks fail in order before any benchmark result counts", () => {
  const reason = (over: Partial<AttemptFacts>) => decideAttempt({ ...good, ...over }).reason;
  expect(reason({ agentOk: false, filesChanged: 0 })).toBe("agent-error");
  expect(reason({ filesChanged: 0, outsideEditable: ["x"] })).toBe("no-change");
  expect(reason({ outsideEditable: ["x"], tampered: ["t"] })).toBe("outside-editable");
  expect(reason({ tampered: ["t"], testsPassed: false })).toBe("tampered");
  expect(reason({ testsPassed: false })).toBe("tests-failed");
  expect(reason({ testsPassed: null })).toBe("tests-failed");
  expect(reason({ tuning: undefined })).toBe("no-verdict");
});

test("losses, prunes and inconclusive tuning results are discarded", () => {
  const reason = (tuning: AttemptFacts["tuning"]) => decideAttempt({ ...good, tuning }).reason;
  expect(reason({ category: "loss" })).toBe("loss");
  expect(reason({ category: "loss", pruned: "clearly worse" })).toBe("pruned");
  expect(reason({ category: "max-reached" })).toBe("no-verdict");
  expect(reason({ category: "too-noisy" })).toBe("no-verdict");
  expect(reason({ category: "failed" })).toBe("no-verdict");
  for (const f of [good, { ...good, heldOut: undefined }]) {
    expect(decideAttempt({ ...f, tuning: { category: "loss" } }).verdict).toBe("discarded");
  }
});

test("at a tie the smaller diff is kept only when held-out items show no loss and a verdict", () => {
  const tie = { ...good, tuning: { category: "even" as const } };
  const smaller = { added: 1, deleted: 4 };
  expect(decideAttempt({ ...tie, diff: { added: 3, deleted: 1 } })).toEqual({
    verdict: "discarded",
    reason: "even",
  });
  expect(decideAttempt({ ...tie, diff: { added: 2, deleted: 2 } }).reason).toBe("even");
  for (const category of ["win", "even", "max-reached"] as const) {
    expect(decideAttempt({ ...tie, diff: smaller, heldOut: { category } })).toEqual({
      verdict: "kept",
      reason: "simpler",
    });
  }
  expect(decideAttempt({ ...tie, diff: smaller, heldOut: { category: "loss" } }).reason).toBe(
    "loss",
  );
  expect(decideAttempt({ ...tie, diff: smaller, heldOut: { category: "failed" } }).reason).toBe(
    "no-verdict",
  );
});

test("held-out items run only for a win or a simpler tie", () => {
  expect(isSimpler({ added: 0, deleted: 1 })).toBe(true);
  expect(isSimpler({ added: 1, deleted: 1 })).toBe(false);
  expect(needsHeldOut("win", { added: 5, deleted: 0 })).toBe(true);
  expect(needsHeldOut("win", { added: 5, deleted: 0 }, "clearly worse")).toBe(false);
  expect(needsHeldOut("even", { added: 0, deleted: 2 })).toBe(true);
  expect(needsHeldOut("even", { added: 2, deleted: 0 })).toBe(false);
  expect(needsHeldOut("loss", { added: 0, deleted: 2 })).toBe(false);
  expect(needsHeldOut("max-reached", { added: 0, deleted: 2 })).toBe(false);
});
