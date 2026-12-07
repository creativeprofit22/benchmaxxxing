// The one place for test timeouts, concurrency and grouping.
import { Glob } from "bun";
import { mkdirSync } from "node:fs";
import { recordFailures } from "./failed-reporter.ts";

export type Settings = { readonly timeoutMs: number; readonly concurrency: number };
export type Group = "fast" | "real";

// The timeout is a hang alarm, not a speed check: the machine is old and the disk is slow.
export const FAST: Settings = { timeoutMs: 30_000, concurrency: 2 };
export const REAL: Settings = { timeoutMs: 120_000, concurrency: 1 };

export const LAYERS = ["contract", "core", "run", "connect", "cli"] as const;
export type Layer = (typeof LAYERS)[number];

export const JUNIT_FILE = ".gg/junit.xml";
export const LAST_FAILED_FILE = ".gg/last-failed.json";

export const isReal = (file: string): boolean => file.endsWith(".real.test.ts");

export function settingsFor(group: Group): Settings {
  return group === "fast" ? FAST : REAL;
}

export function listTests(
  group: Group,
  opts: { layers?: readonly Layer[]; scripts?: boolean } = {},
): string[] {
  const dirs = (opts.layers ?? LAYERS).map((l) => `src/${l}`);
  if (opts.scripts ?? opts.layers === undefined) dirs.push("scripts");
  const files: string[] = [];
  for (const dir of dirs) {
    for (const f of new Glob("**/*.test.ts").scanSync({ cwd: dir })) {
      const path = `${dir}/${f.replaceAll("\\", "/")}`;
      if (isReal(path) === (group === "real")) files.push(path);
    }
  }
  return files.sort();
}

export function runBunTests(
  files: readonly string[],
  settings: Settings,
  extraArgs: readonly string[] = [],
): number {
  if (files.length === 0) {
    console.log("no tests");
    return 0;
  }
  mkdirSync(".gg", { recursive: true });
  const cmd = [
    process.execPath,
    "test",
    `--timeout=${settings.timeoutMs}`,
    "--concurrent",
    `--max-concurrency=${settings.concurrency}`,
    "--reporter=junit",
    `--reporter-outfile=${JUNIT_FILE}`,
    ...extraArgs,
    ...files.map((f) => `./${f}`),
  ];
  const { exitCode } = Bun.spawnSync(cmd, { stdio: ["inherit", "inherit", "inherit"] });
  const code = exitCode ?? 1;
  recordFailures(JUNIT_FILE, LAST_FAILED_FILE, files, code);
  return code;
}
