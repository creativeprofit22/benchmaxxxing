import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { executeCriteria } from "./criteria.ts";
import { executeDetect } from "./detect.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "bmx-cli-detect-"));
  temps.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

test("detect writes a draft that bench criteria can read, flagged until explained", () => {
  const dir = project({
    "package.json": JSON.stringify({
      packageManager: "bun@1.4.5",
      scripts: { test: "bun test", lint: "oxlint" },
    }),
    "docs/benchmarks/vs-x.md": "# x against Playwright\n\n| a | 5 ms |\n",
  });
  const result = executeDetect({ path: dir, label: "." });
  expect(result.ok).toBe(true);
  expect(result.text).toStartWith(
    "Wrote .gg/bench/criteria.draft.json: 18 baseline and 2 project criteria, all marked needsReason.",
  );
  expect(result.text).toContain("  check: bun run test -> correctness");
  expect(result.text).toContain("  check: bun run lint -> script-lint");
  expect(result.text).toContain(
    '  doc: docs/benchmarks/vs-x.md "x against Playwright" (rivals Playwright; 1 line with numbers)',
  );
  expect(result.text).toContain("bench criteria .gg/bench/criteria.draft.json");

  const cards = executeCriteria({ path: ".gg/bench/criteria.draft.json", cwd: dir, root: dir });
  if (!cards.ok) throw new Error(cards.errors.join("; "));
  expect(cards.text).toContain("Why: not given yet");
  expect(cards.text).toContain("20 needs reason");

  const again = executeDetect({ path: dir, label: "." });
  expect(again).toEqual({
    ok: false,
    text: "bench: .: .gg/bench/criteria.draft.json already exists; finish or delete it before drafting again.",
  });
});

test("an empty folder still gets the baseline draft", () => {
  const dir = project({});
  const result = executeDetect({ path: dir, label: "proj" });
  expect(result.text).toContain("Wrote proj/.gg/bench/criteria.draft.json");
  expect(result.text).toContain("Found nothing beyond the baseline.");
  expect(existsSync(join(dir, ".gg", "bench", "criteria.draft.json"))).toBe(true);
});
