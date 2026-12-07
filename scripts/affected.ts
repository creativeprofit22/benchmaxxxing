// Runs only the tests affected by changes since a git base (default HEAD), untracked files included.
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { clearFailures, readLastFailed, type FailedTest } from "./failed-reporter.ts";
import {
  FAST,
  LAST_FAILED_FILE,
  LAYERS,
  REAL,
  isReal,
  listTests,
  runBunTests,
  type Layer,
  type Settings,
} from "./test-config.ts";

// Layers that import a layer and so must re-test when it changes.
export const DEPENDENTS: Record<Layer, readonly Layer[]> = {
  contract: ["run", "connect", "cli"],
  core: ["run", "connect", "cli"],
  run: ["connect", "cli"],
  connect: ["cli"],
  cli: [],
};

const RUN_EVERYTHING = new Set([
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
  ".oxlintrc.json",
  ".oxfmtrc.json",
]);

export type Selection = { all: boolean; layers: Layer[]; real: boolean; reasons: string[] };

export function selectTests(files: readonly string[]): Selection {
  let all = false;
  let real = false;
  const layers = new Set<Layer>();
  const reasons: string[] = [];
  for (const raw of files) {
    const file = raw.replaceAll("\\", "/");
    if (RUN_EVERYTHING.has(file) || file.startsWith("scripts/")) {
      all = true;
      reasons.push(`${file}: project config or tooling, run everything`);
      continue;
    }
    // Sample files are read by the cli tests; docs still run nothing.
    if (file.startsWith("examples/") && !file.endsWith(".md")) {
      layers.add("cli");
      reasons.push(`${file}: sample used by cli tests, cli`);
      continue;
    }
    const m = /^src\/([^/]+)\//.exec(file);
    if (!m) {
      if (file.startsWith("src/")) {
        all = true;
        reasons.push(`${file}: outside any layer, run everything`);
      }
      continue;
    }
    const layer = LAYERS.find((l) => l === m[1]);
    if (!layer) {
      all = true;
      reasons.push(`${file}: unknown layer, run everything`);
      continue;
    }
    layers.add(layer);
    for (const d of DEPENDENTS[layer]) layers.add(d);
    if (layer === "run" || layer === "connect") real = true;
    reasons.push(`${file}: ${[layer, ...DEPENDENTS[layer]].join(", ")}`);
  }
  if (all) return { all, layers: [...LAYERS], real: true, reasons };
  return { all, layers: LAYERS.filter((l) => layers.has(l)), real, reasons };
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildNamePattern(names: readonly string[]): string {
  return `^(?:${names.map(escapeRegex).join("|")})$`;
}

// A whole-file entry (empty name) re-runs the file without a name filter.
export function rerunArgs(names: readonly string[]): string[] {
  if (names.includes("")) return [];
  return [`--test-name-pattern=${buildNamePattern(names)}`];
}

function git(args: string[], cwd: string, env?: Record<string, string>) {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, ...env } });
  return { ok: r.exitCode === 0, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
}

export class GitBaseError extends Error {}

export function changedFiles(base = "HEAD", cwd = "."): string[] {
  let target = base;
  if (!git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`], cwd).ok) {
    if (base !== "HEAD") throw new GitBaseError(`not a git commit: ${base}`);
    // No commits yet: compare against the empty tree.
    target = git(["hash-object", "-t", "tree", "/dev/null"], cwd).out;
    if (!target) target = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  }
  const index = resolve(cwd, git(["rev-parse", "--git-path", "index"], cwd).out);
  const tmp = join(tmpdir(), `affected-index-${process.pid}-${Date.now()}`);
  try {
    if (existsSync(index)) copyFileSync(index, tmp);
    const env = { GIT_INDEX_FILE: tmp };
    const add = git(["-c", "core.safecrlf=false", "add", "-A"], cwd, env);
    if (!add.ok) throw new Error(`git add failed: ${add.err}`);
    const diff = git(["diff", "--cached", "--name-only", "--no-renames", target], cwd, env);
    if (!diff.ok) throw new Error(`git diff failed: ${diff.err}`);
    return diff.out ? diff.out.split("\n").map((l) => l.trim()) : [];
  } finally {
    rmSync(tmp, { force: true });
    rmSync(`${tmp}.lock`, { force: true });
  }
}

export type TestRunner = (
  files: readonly string[],
  settings: Settings,
  extraArgs?: readonly string[],
) => number;

// Re-runs every file even after one fails, so no recorded failure is dropped.
export function rerunFailures(failed: readonly FailedTest[], run: TestRunner): number {
  const byFile = new Map<string, string[]>();
  for (const f of failed) byFile.set(f.file, [...(byFile.get(f.file) ?? []), f.name]);
  let code = 0;
  for (const [file, names] of byFile) {
    const args = rerunArgs(names);
    console.log(
      args.length === 0
        ? `re-running all tests in ${file}`
        : `re-running ${names.length} failed test(s) in ${file}`,
    );
    const settings = isReal(file) ? REAL : FAST;
    const c = run([file], settings, args);
    code ||= c;
  }
  return code;
}

function runFailedOnly(): number {
  const failed = readLastFailed(LAST_FAILED_FILE);
  if (failed.length === 0) {
    console.log(`no recorded failures in ${LAST_FAILED_FILE}`);
    return 0;
  }
  clearFailures(LAST_FAILED_FILE);
  return rerunFailures(failed, runBunTests);
}

function main(argv: string[]): number {
  if (argv.includes("--failed-only")) return runFailedOnly();
  const base = argv.find((a) => !a.startsWith("--")) ?? "HEAD";
  let files: string[];
  try {
    files = changedFiles(base);
  } catch (e) {
    if (e instanceof GitBaseError) {
      console.error(e.message);
      return 2;
    }
    throw e;
  }
  const sel = selectTests(files);
  console.log(`changed since ${base}: ${files.length} file(s)`);
  for (const r of sel.reasons) console.log(`  ${r}`);
  if (sel.layers.length === 0) {
    console.log("nothing to test");
    return 0;
  }
  clearFailures(LAST_FAILED_FILE);
  const fast = listTests("fast", { layers: sel.layers, scripts: sel.all });
  let code = runBunTests(fast, FAST);
  if (sel.real) {
    const real = listTests("real", { layers: sel.layers, scripts: sel.all });
    const c = runBunTests(real, REAL);
    code ||= c;
  }
  return code;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
