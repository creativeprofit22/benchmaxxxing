import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { BASELINE_CRITERIA } from "../core/baseline-criteria.ts";
import {
  agentsHeadings,
  buildDraft,
  cargoFacts,
  type DetectFs,
  docFacts,
  DRAFT_FILE,
  headingFacts,
  nodeDetectFs,
  pyprojectFacts,
  rivalsIn,
  runPrefix,
  scanProject,
  scriptFacts,
  writeDraft,
} from "./detect.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function project(files: Record<string, string | object>): string {
  const dir = mkdtempSync(join(tmpdir(), "bmx-detect-"));
  temps.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
  }
  return dir;
}
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    out[relative(dir, full).replaceAll("\\", "/")] = readFileSync(full, "utf8");
  }
  return out;
}

test("check-like package.json scripts become commands with the project's run prefix", () => {
  const pkg = {
    scripts: {
      test: "bun test",
      "test:real": "x",
      lint: "oxlint",
      typecheck: "tsc",
      "format:check": "x",
      bench: "x",
      dev: "vite",
      build: "x",
      latest: "x",
      format: "x",
    },
  };
  const facts = scriptFacts(pkg, "pnpm run");
  expect(facts.map((f) => f.command)).toEqual([
    "pnpm run test",
    "pnpm run test:real",
    "pnpm run lint",
    "pnpm run typecheck",
    "pnpm run format:check",
    "pnpm run bench",
  ]);
  expect(facts.filter((f) => f.isTest).map((f) => f.id)).toEqual(["script-test"]);
  expect(facts[1]!.id).toBe("script-test-real");
  expect(runPrefix({ packageManager: "bun@1.4.5" }, null)).toBe("bun run");
  expect(runPrefix({}, "yarn.lock")).toBe("yarn run");
  expect(runPrefix({}, null)).toBe("npm run");
  expect(scriptFacts({ scripts: [] }, "npm run")).toEqual([]);
});

test("Cargo.toml and pyproject.toml give their usual test and lint commands", () => {
  expect(
    cargoFacts(Bun.TOML.parse('[package]\nname = "x"\n[[bench]]\nname = "b"\n') as never),
  ).toEqual([
    { id: "cargo-test", command: "cargo test", source: "Cargo.toml", isTest: true },
    { id: "cargo-bench", command: "cargo bench", source: "Cargo.toml [[bench]]", isTest: false },
  ]);
  expect(cargoFacts({})).toEqual([]);
  const py = Bun.TOML.parse(
    '[tool.pytest.ini_options]\naddopts = "-q"\n[tool.ruff]\nline-length = 100\n[tool.mypy]\nstrict = true\n',
  ) as never;
  expect(pyprojectFacts(py).map((f) => [f.command, f.isTest])).toEqual([
    ["pytest", true],
    ["ruff check", false],
    ["mypy", false],
  ]);
});

test("rivals come from vs/against phrases in headings and table headers", () => {
  expect(rivalsIn("drivah against Playwright and agent-browser")).toEqual([
    "Playwright",
    "agent-browser",
  ]);
  expect(rivalsIn("Speed vs. esbuild, Rollup & webpack (2026)")).toEqual([
    "esbuild",
    "Rollup",
    "webpack",
  ]);
  expect(rivalsIn("Results")).toEqual([]);
  const doc = docFacts(
    "docs/benchmarks/vs-competitors.md",
    [
      "# drivah against Playwright and agent-browser",
      "",
      "| Task | drivah | vs Puppeteer |",
      "|---|---|---|",
      "| open page | 120 ms | 340 ms |",
      "| memory | 80 MB | 120 MB |",
      "Version 1.2.3 has no units.",
      "```",
      "# not a heading vs Hidden",
      "took 999 ms",
      "```",
    ].join("\n"),
  );
  expect(doc.title).toBe("drivah against Playwright and agent-browser");
  expect(doc.rivals).toEqual(["Playwright", "agent-browser", "Puppeteer"]);
  expect(doc.numbers).toEqual(["| open page | 120 ms | 340 ms |", "| memory | 80 MB | 120 MB |"]);
});

test("PERF-style docs keep up to 10 lines with numbers; no title falls back to the file name", () => {
  const rows = Array.from({ length: 12 }, (_, i) => `| query ${i} | ${i + 1}.5 ms |`);
  const doc = docFacts("docs/PERF.md", ["Query times at 10,000 contacts", "", ...rows].join("\n"));
  expect(doc.title).toBe("PERF");
  expect(doc.rivals).toEqual([]);
  expect(doc.numbers).toHaveLength(10);
  expect(doc.numbers[0]).toBe("| query 0 | 1.5 ms |");
});

test("AGENTS.md headings map to baseline entries, ignoring fenced code", () => {
  const headings = agentsHeadings(
    "# AGENTS.md\n## Layers (src/)\n```md\n## Tests in code\n```\n## Tests\n### Permissions\n## Misc\n",
  );
  expect(headings).toEqual(["AGENTS.md", "Layers (src/)", "Tests", "Permissions", "Misc"]);
  expect(headingFacts(headings)).toEqual([
    { heading: "Layers (src/)", baselineIds: ["one-way-layers"] },
    { heading: "Tests", baselineIds: ["affected-tests"] },
    { heading: "Permissions", baselineIds: ["security"] },
  ]);
});

test("the draft holds the baseline plus facts, all needing a reason, and validates", () => {
  const { draft, errors } = buildDraft({
    checks: [
      {
        id: "script-test",
        command: "bun run test",
        source: 'package.json script "test"',
        isTest: true,
      },
      {
        id: "script-lint",
        command: "bun run lint",
        source: 'package.json script "lint"',
        isTest: false,
      },
      { id: "cargo-test", command: "cargo test", source: "Cargo.toml", isTest: true },
    ],
    docs: [
      { path: "docs/benchmarks/speed.md", title: "Speed", rivals: ["esbuild"], numbers: ["1 ms"] },
      { path: "docs/PERF.md", title: "PERF", rivals: [], numbers: [] },
    ],
    headings: [{ heading: "Layers", baselineIds: ["one-way-layers"] }],
  });
  expect(errors).toEqual([]);
  expect(Object.keys(draft.baseline)).toEqual(BASELINE_CRITERIA.map((c) => c.id));
  for (const o of Object.values(draft.baseline)) expect(o.needsReason).toBe(true);
  expect(draft.baseline.correctness).toEqual({
    needsReason: true,
    check: { command: "bun run test" },
    note: 'Found in package.json script "test".',
  });
  expect(draft.baseline["up-to-date"]!.note).toContain("esbuild");
  expect(draft.baseline["one-way-layers"]!.note).toBe('AGENTS.md has a heading "Layers".');
  expect(draft.criteria.map((c) => c.id)).toEqual([
    "script-lint",
    "cargo-test",
    "doc-speed",
    "doc-perf",
  ]);
  for (const c of draft.criteria) expect(c.needsReason).toBe(true);
  expect(draft.criteria[2]).toMatchObject({
    targetSource: { kind: "rival", name: "esbuild (docs/benchmarks/speed.md)" },
    note: "Numbers found:\n- 1 ms",
  });
  expect(draft.criteria[3]!.targetSource).toEqual({ kind: "own-best", name: "docs/PERF.md" });
});

const FIXTURE = {
  "package.json": {
    name: "fixture",
    scripts: { test: "bun test", lint: "oxlint", "test:e2e": "playwright test", dev: "vite" },
  },
  "bun.lock": "{}",
  "docs/benchmarks/vs-x.md":
    "# fixture against Playwright and agent-browser\n\n| step | fixture | Playwright |\n|---|---|---|\n| click | 12 ms | 30 ms |\n",
  "docs/benchmarks/notes.txt": "not markdown",
  "docs/benchmarks/sub/deep.md": "# deep vs Nobody\n",
  "docs/PERF.md": "# Query times\n\nAt 10,000 contacts: 4.2 ms per search.\n",
  "AGENTS.md": "# AGENTS\n## Layers (src/)\n## Tests\n",
  "node_modules/a/package.json": { scripts: { test: "decoy" } },
  "target/debug/x.md": "decoy",
  ".git/HEAD": "ref: refs/heads/main",
  "src/x.ts": "export {};",
};

test("a temp project: reads only the allowed paths and adds only the draft file", () => {
  const dir = project(FIXTURE);
  const touched: string[] = [];
  const rec = (p: string) => touched.push(relative(dir, p).replaceAll("\\", "/"));
  const fs: DetectFs = {
    readText: (p) => (rec(p), nodeDetectFs.readText(p)),
    listFiles: (p) => (rec(p), nodeDetectFs.listFiles(p)),
    exists: (p) => (rec(p), nodeDetectFs.exists(p)),
  };
  const before = snapshot(dir);
  const { facts, problems } = scanProject(dir, fs);
  expect(problems).toEqual([]);
  const allowed = new Set([
    "package.json",
    "Cargo.toml",
    "pyproject.toml",
    "bun.lock",
    "pnpm-lock.yaml",
    "yarn.lock",
    "docs/benchmarks",
    "docs/benchmarks/vs-x.md",
    "docs/PERF.md",
    "AGENTS.md",
  ]);
  for (const p of touched) expect(allowed.has(p)).toBe(true);
  expect(touched).toContain("docs/benchmarks/vs-x.md");
  expect(facts.checks.map((c) => c.command)).toEqual([
    "bun run test",
    "bun run lint",
    "bun run test:e2e",
  ]);
  expect(facts.docs.map((d) => d.path)).toEqual(["docs/benchmarks/vs-x.md", "docs/PERF.md"]);
  expect(facts.docs[0]!.rivals).toEqual(["Playwright", "agent-browser"]);

  const { draft, errors } = buildDraft(facts);
  expect(errors).toEqual([]);
  const written = writeDraft(dir, draft);
  expect(written.ok).toBe(true);
  const after = snapshot(dir);
  expect(Object.keys(after).filter((k) => !(k in before))).toEqual([DRAFT_FILE]);
  for (const [k, v] of Object.entries(before)) expect(after[k]).toBe(v);
  expect(JSON.parse(after[DRAFT_FILE]!)).toEqual(draft);
});

test("refuses to overwrite a draft in progress or an approved criteria.json", () => {
  const { draft } = buildDraft({ checks: [], docs: [], headings: [] });
  const dir = project({ ".gg/bench/criteria.draft.json": "half-done" });
  expect(writeDraft(dir, draft)).toEqual({
    ok: false,
    reason:
      ".gg/bench/criteria.draft.json already exists; finish or delete it before drafting again",
  });
  expect(readFileSync(join(dir, DRAFT_FILE), "utf8")).toBe("half-done");

  for (const approved of ["criteria.json", ".gg/bench/criteria.json"]) {
    const dir2 = project({ [approved]: "approved" });
    const result = writeDraft(dir2, draft);
    expect(result).toEqual({
      ok: false,
      reason: `${approved} is already approved; edit that instead of drafting a new one`,
    });
    expect(snapshot(dir2)).toEqual({ [approved]: "approved" });
  }
});

test("broken manifests become problems, not crashes", () => {
  const dir = project({ "package.json": "{nope", "Cargo.toml": "[package\n" });
  const { facts, problems } = scanProject(dir);
  expect(facts.checks).toEqual([]);
  expect(problems).toHaveLength(2);
  expect(problems[0]).toStartWith("package.json: not valid JSON");
  expect(problems[1]).toStartWith("Cargo.toml: not valid TOML");
});
