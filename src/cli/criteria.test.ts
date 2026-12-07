import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stamp } from "../contract/versioned.ts";
import { configHash, loadConfig } from "./config.ts";
import { executeCriteria } from "./criteria.ts";
import { appendHistory, HISTORY_FILE, HISTORY_KIND, readHistory, type HistoryLine } from "./run.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bmx-cli-criteria-"));
  temps.push(dir);
  return dir;
}

const EXAMPLES = join(import.meta.dir, "..", "..", "examples");
const sampleHash = (() => {
  const loaded = loadConfig(join(EXAMPLES, "speed.sample.json"));
  if (!loaded.ok) throw new Error(loaded.errors.join("; "));
  return configHash(loaded.config);
})();

function line(hash: string, date: string, text: string, commit: string | null = null): HistoryLine {
  return {
    id: date,
    date,
    commit,
    configHash: hash,
    seed: 1,
    candidates: [
      { name: "A", command: "a", args: [] },
      { name: "B", command: "b", args: [] },
    ],
    metric: "wallMs",
    verdict: { category: "win", text },
    interval: { lower: 0.1, upper: 0.2 },
    runs: { used: 10, max: 10, redone: 0, dropped: 0, unknown: 0, tooSmall: 0 },
  };
}

const card = (text: string, id: string): string => {
  const start = text.indexOf(`\n  ${id} (`);
  expect(start).toBeGreaterThan(-1);
  const end = text.indexOf("\n\n", start + 1);
  return text.slice(start + 1, end === -1 ? undefined : end);
};

test("readHistory skips broken lines and returns the readable ones", () => {
  const root = tempDir();
  expect(readHistory(root)).toEqual([]);
  appendHistory(root, line("h1", "2026-12-01T00:00:00.000Z", "first"));
  appendFileSync(join(root, HISTORY_FILE), "not json\n\n");
  appendFileSync(join(root, HISTORY_FILE), `${JSON.stringify(stamp("other", {}, 1))}\n`);
  appendFileSync(
    join(root, HISTORY_FILE),
    `${JSON.stringify(stamp(HISTORY_KIND, { configHash: 1 }, 1))}\n`,
  );
  appendHistory(root, line("h2", "2026-12-02T00:00:00.000Z", "second"));
  expect(readHistory(root).map((l) => l.verdict.text)).toEqual(["first", "second"]);
});

test("the sample profile shows the latest matching history line with its date and commit", () => {
  const root = tempDir();
  appendHistory(
    root,
    line(sampleHash, "2026-12-03T10:00:00.000Z", "B is 12% faster than A.", "abcdef1234567890"),
  );
  appendHistory(root, line(sampleHash, "2026-11-01T10:00:00.000Z", "older verdict"));
  appendHistory(root, line("0".repeat(64), "2026-12-05T10:00:00.000Z", "other config"));
  appendFileSync(join(root, HISTORY_FILE), "{broken\n");
  const result = executeCriteria({ path: join(EXAMPLES, "criteria.sample.json"), cwd: root, root });
  if (!result.ok) throw new Error(result.errors.join("; "));
  const text = result.text;
  expect(card(text, "speed")).toContain(
    "    Now: B is 12% faster than A. (measured 2026-12-03, commit abcdef1)",
  );
  expect(text).not.toContain("older verdict");
  expect(text).not.toContain("other config");

  expect(text.indexOf("\nMUST\n")).toBeLessThan(text.indexOf("\nSHOULD\n"));
  expect(text.indexOf("\nSHOULD\n")).toBeLessThan(text.indexOf("\nNICE\n"));
  expect(card(text, "correctness")).toContain("    Flags: wish (no check measures it yet)");
  expect(card(text, "correctness")).toContain(
    "    Target: not set: take one from a rival, your own best, or a named standard",
  );
  expect(card(text, "speed")).not.toContain("Flags:");
  expect(card(text, "up-to-date")).toContain("    Measured by: bench fresh");
  expect(card(text, "footprint")).toContain(
    "    Now: 4 runtime dependencies (entered by hand, measured 2026-12-01)",
  );
  expect(card(text, "event-triggered-work")).toContain("unsourced target");
  expect(card(text, "event-triggered-work")).toContain("Note: Opt-in example");
  expect(card(text, "agent-actions")).toContain("(agent-native)");
  expect(card(text, "one-way-layers")).toContain("      Rust: ");
  expect(text).toContain(
    "DOES NOT APPLY\n\n  portability: Runs only on the team's Windows build machines.",
  );
  expect(text).not.toContain("\n  portability (");
  expect(text.endsWith("19 flags: 18 wish, 1 unsourced target.")).toBe(true);
});

test("a config check with no history says not measured yet; a broken config is flagged", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "bad.json"), JSON.stringify({ candidates: [] }));
  writeFileSync(
    join(dir, "criteria.json"),
    JSON.stringify({
      baseline: {
        speed: { check: { config: join(EXAMPLES, "speed.sample.json") } },
        "resource-use": { check: { config: "bad.json" } },
      },
    }),
  );
  const result = executeCriteria({ cwd: dir, root: dir });
  if (!result.ok) throw new Error(result.errors.join("; "));
  expect(result.text.startsWith("Criteria from criteria.json.")).toBe(true);
  expect(card(result.text, "speed")).toContain("    Now: not measured yet");
  expect(card(result.text, "resource-use")).toContain(
    "Flags: check config cannot be loaded: candidates:",
  );
  expect(result.text).toContain("1 check config cannot be loaded");
});

test("with no criteria.json the baseline alone is shown; a bad profile returns its errors", () => {
  const dir = tempDir();
  const result = executeCriteria({ cwd: dir, root: dir });
  expect(
    result.ok &&
      result.text.startsWith(
        "No criteria.json or .gg/bench/criteria.json here; showing the baseline only.",
      ),
  ).toBe(true);
  mkdirSync(join(dir, "p"));
  writeFileSync(join(dir, "p", "c.json"), "{ nope");
  const broken = executeCriteria({ path: "p/c.json", cwd: dir, root: dir });
  expect(broken.ok).toBe(false);
  writeFileSync(join(dir, "p", "c.json"), JSON.stringify({ baseline: { nope: {} } }));
  expect(executeCriteria({ path: "p/c.json", cwd: dir, root: dir })).toEqual({
    ok: false,
    label: "p/c.json",
    errors: ['baseline.nope: not a baseline criterion; add it under "criteria" instead'],
  });
});

test("a history line with an unparseable date is skipped and does not hide newer lines", () => {
  const root = tempDir();
  appendHistory(root, line(sampleHash, "not a date", "bad date verdict"));
  appendHistory(root, line(sampleHash, "2026-12-04T10:00:00.000Z", "valid verdict"));
  expect(readHistory(root).map((l) => l.verdict.text)).toEqual(["valid verdict"]);
  const result = executeCriteria({ path: join(EXAMPLES, "criteria.sample.json"), cwd: root, root });
  if (!result.ok) throw new Error(result.errors.join("; "));
  expect(card(result.text, "speed")).toContain("    Now: valid verdict (measured 2026-12-04)");
  expect(result.text).not.toContain("bad date verdict");
});

test("a drafted entry without why says so and carries the needs-reason flag", () => {
  const root = tempDir();
  writeFileSync(
    join(root, "draft.json"),
    JSON.stringify({
      baseline: { speed: { needsReason: true, note: "docs/PERF.md has timings" } },
      criteria: [
        { id: "script-lint", what: "Lint", priority: "should", needsReason: true, note: "a\n- b" },
      ],
    }),
  );
  const result = executeCriteria({ path: "draft.json", cwd: root, root });
  expect(card(result.ok ? result.text : "", "script-lint")).toContain("    Note: a\n      - b");
  if (!result.ok) throw new Error(result.errors.join("; "));
  const lint = card(result.text, "script-lint");
  expect(lint).toContain("    Why: not given yet");
  expect(lint).toContain(
    "    Flags: needs reason (say why it matters here, then remove needsReason); wish (no check measures it yet)",
  );
  expect(card(result.text, "speed")).toContain("    Note: docs/PERF.md has timings");
  expect(result.text).toContain("2 needs reason");
});

test("with no path and only .gg/bench/criteria.json, that file is used", () => {
  const dir = tempDir();
  mkdirSync(join(dir, ".gg", "bench"), { recursive: true });
  writeFileSync(
    join(dir, ".gg", "bench", "criteria.json"),
    JSON.stringify({ baseline: { correctness: { note: "approved draft note" } } }),
  );
  const result = executeCriteria({ cwd: dir, root: dir });
  if (!result.ok) throw new Error(result.errors.join("; "));
  expect(result.text).toStartWith("Criteria from .gg/bench/criteria.json.");
  expect(result.text).toContain("approved draft note");
});
