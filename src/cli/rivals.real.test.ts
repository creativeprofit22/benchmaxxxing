import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LoadSource } from "../run/load.ts";
import { main } from "./main.ts";
import { HISTORY_FILE } from "./run.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Idle load and no A/A check: real processes, but no verdict can flip on a busy machine.
const idle: LoadSource = { snapshot: () => ({ busyMs: 0, totalMs: 0 }) };

test("the rivals sample runs end to end: three racers, a reported number, steps and a version check", async () => {
  const root = mkdtempSync(join(tmpdir(), "bmx-rivals-real-"));
  temps.push(root);
  const sample = JSON.parse(
    readFileSync(resolve(import.meta.dir, "../../examples/rivals.sample.json"), "utf8"),
  );
  writeFileSync(
    join(root, "bench.json"),
    JSON.stringify({ ...sample, maxRuns: 12, aaRepeats: 0, minEffect: 0.5 }),
  );
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["run", "bench.json"], {
    cwd: root,
    learnDir: join(root, ".learn"),
    codeKey: () => "code-1",
    load: idle,
    sleep: async () => {},
    commit: () => null,
    out: (t) => out.push(t),
    err: (t) => err.push(t),
  });
  expect(err[0]).toBe("bench: comparing split with spread, concat, up to 12 runs, seed 1");
  expect(code).toBe(0);
  const text = out.join("\n");
  expect(text).toContain("| Item | split | vs spread | vs concat |");
  expect(text).toContain("## ⚡ workMs");
  expect(text).toContain("## ✅ Runs that worked\n\n| Item | spread | concat | split |");
  expect(text).toContain("## 📊 Other readings (information only)");
  expect(text).toMatch(/Versions: spread \d+\.\d+\.\d+/);
  const line = JSON.parse(readFileSync(join(root, HISTORY_FILE), "utf8").trim()).data;
  expect(line.comparisons.map((c: { rival: string }) => c.rival)).toEqual(["spread", "concat"]);
  expect(line.versions.spread).toMatch(/^\d+\.\d+\.\d+/);
  expect(line.tally.split.ab.failed).toBe(0);
  expect(line.tally.split.ab.runs).toBeGreaterThan(0);
});
