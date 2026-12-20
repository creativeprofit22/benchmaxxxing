import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LoadSource } from "../run/load.ts";
import { main } from "./main.ts";
import { HISTORY_FILE } from "./run.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "bmx-cli-real-"));
  temps.push(dir);
  return dir;
}

// Idle load and no A/A check: real processes, but the verdict can't flip on a busy or unlucky machine.
const idle: LoadSource = { snapshot: () => ({ busyMs: 0, totalMs: 0 }) };

test("bench run on two real bun -e candidates says the no-op wins and records it", async () => {
  const root = tempRoot();
  writeFileSync(
    join(root, "bench.json"),
    JSON.stringify({
      candidates: [
        { name: "sleepy", command: process.execPath, args: ["-e", "await Bun.sleep(150)"] },
        { name: "noop", command: process.execPath, args: ["-e", ""] },
      ],
      items: ["x"],
      maxRuns: 40,
      seed: 11,
      aaRepeats: 0,
    }),
  );
  const out: string[] = [];
  const code = await main(["run", "bench.json"], {
    cwd: root,
    learnDir: join(root, ".learn"),
    codeKey: () => "code-1",
    load: idle,
    sleep: async () => {},
    out: (t) => out.push(t),
    err: () => {},
  });
  expect(code).toBe(0);
  expect(out[0]).toStartWith("**noop is ");
  expect(out[0]).toContain("faster than sleepy (sure).**");
  expect(out[0]).toContain("| Item | noop | vs sleepy |");
  const lines = readFileSync(join(root, HISTORY_FILE), "utf8").trim().split("\n");
  expect(lines).toHaveLength(1);
  const { kind, data } = JSON.parse(lines[0]!);
  expect(kind).toBe("history-line");
  expect(data.verdict.category).toBe("win");
  expect(data.verdict.text).toMatch(/^noop is .+ faster than sleepy \(sure\)\. Stopped after/);
  expect(data.seed).toBe(11);
  // The temp folder is normally outside any git repository.
  expect(data.commit === null || /^[0-9a-f]{40,64}$/.test(data.commit)).toBe(true);
  expect(data.configHash).toMatch(/^[0-9a-f]{64}$/);
  expect(data.candidates.map((c: { name: string }) => c.name)).toEqual(["sleepy", "noop"]);
  expect(data.interval.lower).toBeGreaterThan(0);
  expect(data.runs.max).toBe(40);
  expect(data.metric).toBe("wallMs");
  expect(data.runs.unknown).toBe(0);
  expect(data.runs.used).toBeGreaterThanOrEqual(10);
  expect(Date.parse(data.date)).not.toBeNaN();
  expect(typeof data.id).toBe("string");
});

test("bin/bench.ts exits 2 and names the bad field", async () => {
  const root = tempRoot();
  const config = join(root, "bad.json");
  writeFileSync(config, JSON.stringify({ candidates: [], items: ["x"], direction: "up" }));
  const proc = Bun.spawnSync([process.execPath, resolve("bin/bench.ts"), "run", config], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = proc.stderr.toString();
  expect(proc.exitCode).toBe(2);
  expect(stderr).toContain("  - candidates: expected a list of 2 to 8 candidates");
  expect(stderr).toContain('  - direction: expected "lower" or "higher", got "up"');
  expect(existsSync(join(root, ".gg"))).toBe(false);
});
