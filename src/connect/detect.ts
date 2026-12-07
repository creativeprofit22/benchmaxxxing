// `bench detect` connector: reads a short, fixed list of a project's files and drafts a criteria profile.
// Writes only <project>/.gg/bench/criteria.draft.json; never walks folders, so node_modules, target and .git stay untouched.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  AGENT_NATIVE_CRITERIA,
  ALL_BASELINE,
  BASELINE_CRITERIA,
} from "../core/baseline-criteria.ts";
import { parseProfile, type TargetSource } from "../core/criteria.ts";

// Every read goes through this, so a test can record exactly which paths were touched.
export type DetectFs = {
  readText(path: string): string | null;
  // File names directly inside a folder (no sub-folders); null when it is not there.
  listFiles(path: string): string[] | null;
  exists(path: string): boolean;
};

export const nodeDetectFs: DetectFs = {
  readText(path) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  },
  listFiles(path) {
    try {
      return readdirSync(path, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.name)
        .sort();
    } catch {
      return null;
    }
  },
  exists: (path) => existsSync(path),
};

// A command the project already runs that could measure something.
export type CheckFact = { id: string; command: string; source: string; isTest: boolean };
export type DocFact = { path: string; title: string; rivals: string[]; numbers: string[] };
export type HeadingFact = { heading: string; baselineIds: string[] };
export type Facts = { checks: CheckFact[]; docs: DocFact[]; headings: HeadingFact[] };
export type ScanResult = { facts: Facts; problems: string[] };

export type DraftCriterion = {
  id: string;
  what: string;
  priority: "should";
  group: "project";
  check?: { command: string };
  targetSource?: TargetSource;
  note?: string;
  needsReason: true;
};
export type DraftOverride = { check?: { command: string }; note?: string; needsReason: true };
export type Draft = {
  agentNative: false;
  baseline: Record<string, DraftOverride>;
  criteria: DraftCriterion[];
};

export const DRAFT_DIR = ".gg/bench";
export const DRAFT_FILE = ".gg/bench/criteria.draft.json";
export const APPROVED_FILES = [".gg/bench/criteria.json", "criteria.json"];
export const BENCH_DOCS_DIR = "docs/benchmarks";
export const PERF_DOC = "docs/PERF.md";
const LOCKFILES: [string, string][] = [
  ["bun.lock", "bun"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function slug(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s === "" ? "item" : s;
}

const CHECK_SCRIPT =
  /^(test|lint|check|typecheck|type-check|format:check|bench|benchmark|e2e|audit)([:-][a-z0-9:_-]+)?$/i;

// "bun run", "pnpm run", ... from packageManager, else from a lockfile's presence, else npm.
export function runPrefix(pkg: unknown, lockfile: string | null): string {
  const pm = isObject(pkg) && typeof pkg.packageManager === "string" ? pkg.packageManager : "";
  const name = pm.split("@")[0];
  if (name === "bun" || name === "pnpm" || name === "yarn" || name === "npm") return `${name} run`;
  const found = LOCKFILES.find(([file]) => file === lockfile);
  return `${found ? found[1] : "npm"} run`;
}

export function scriptFacts(pkg: unknown, prefix: string): CheckFact[] {
  if (!isObject(pkg) || !isObject(pkg.scripts)) return [];
  return Object.entries(pkg.scripts)
    .filter(([name, body]) => CHECK_SCRIPT.test(name) && typeof body === "string")
    .map(([name]) => ({
      id: `script-${slug(name)}`,
      command: `${prefix} ${name}`,
      source: `package.json script "${name}"`,
      isTest: name === "test",
    }));
}

export function cargoFacts(toml: Record<string, unknown>): CheckFact[] {
  if (!isObject(toml.package) && !isObject(toml.workspace)) return [];
  const facts: CheckFact[] = [
    { id: "cargo-test", command: "cargo test", source: "Cargo.toml", isTest: true },
  ];
  if (Array.isArray(toml.bench) && toml.bench.length > 0) {
    facts.push({
      id: "cargo-bench",
      command: "cargo bench",
      source: "Cargo.toml [[bench]]",
      isTest: false,
    });
  }
  return facts;
}

export function pyprojectFacts(toml: Record<string, unknown>): CheckFact[] {
  const tool = isObject(toml.tool) ? toml.tool : {};
  const facts: CheckFact[] = [];
  if (tool.pytest !== undefined) {
    facts.push({
      id: "pytest",
      command: "pytest",
      source: "pyproject.toml [tool.pytest]",
      isTest: true,
    });
  }
  if (tool.ruff !== undefined) {
    facts.push({
      id: "ruff",
      command: "ruff check",
      source: "pyproject.toml [tool.ruff]",
      isTest: false,
    });
  }
  if (tool.mypy !== undefined) {
    facts.push({
      id: "mypy",
      command: "mypy",
      source: "pyproject.toml [tool.mypy]",
      isTest: false,
    });
  }
  return facts;
}

// Lines outside ``` / ~~~ fences.
function proseLines(markdown: string): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const m = /^\s*(```|~~~)/.exec(line);
    if (m) {
      if (fence === null) fence = m[1]!;
      else if (fence === m[1]) fence = null;
      continue;
    }
    if (fence === null) out.push(line);
  }
  return out;
}

const HEADING = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const clean = (text: string): string => text.replace(/[*_`]/g, "").trim();

export function agentsHeadings(markdown: string): string[] {
  const out: string[] = [];
  for (const line of proseLines(markdown)) {
    const m = HEADING.exec(line);
    if (m) out.push(clean(m[2]!));
  }
  return out;
}

const RIVAL_LEAD = /\b(?:vs\.?|versus|against|compared (?:with|to))\s+(.+)$/i;

// The names after "vs", "versus", "against" or "compared with/to", split on commas and "and".
export function rivalsIn(text: string): string[] {
  const m = RIVAL_LEAD.exec(clean(text));
  if (!m) return [];
  return m[1]!
    .replace(/\([^)]*\)/g, " ")
    .split(/\s*,\s*|\s+and\s+|\s*&\s*/i)
    .map((s) =>
      s
        .replace(/^(?:the|and)\s+/i, "")
        .replace(/[.:;!?]+$/, "")
        .trim(),
    )
    .filter((s) => s !== "" && s.split(/\s+/).length <= 3 && /[a-z0-9]/i.test(s));
}

const NUMBER_WITH_UNIT =
  /\d[\d,.]*\s*(?:ms|µs|us|ns|s|sec|secs|seconds|min|KB|kB|MB|GB|%|x|×)(?![A-Za-z])/;
const MAX_NUMBERS = 10;

export function docFacts(path: string, markdown: string): DocFact {
  const lines = proseLines(markdown);
  let title = "";
  const rivals: string[] = [];
  const numbers: string[] = [];
  const addRivals = (text: string) => {
    for (const r of rivalsIn(text)) {
      if (!rivals.some((x) => x.toLowerCase() === r.toLowerCase())) rivals.push(r);
    }
  };
  lines.forEach((line, i) => {
    const h = HEADING.exec(line);
    if (h) {
      if (title === "" && h[1] === "#") title = clean(h[2]!);
      addRivals(h[2]!);
      return;
    }
    const next = lines[i + 1] ?? "";
    // A table header is the row right above a |---|---| separator.
    if (line.includes("|") && /^\s*\|?\s*:?-{3,}/.test(next)) {
      for (const cell of line.split("|")) addRivals(cell);
      return;
    }
    if (/^\s*\|?\s*:?-{3,}/.test(line)) return;
    if (numbers.length < MAX_NUMBERS && NUMBER_WITH_UNIT.test(line)) {
      const text = line.trim().replace(/\s+/g, " ");
      numbers.push(text.length > 200 ? `${text.slice(0, 197)}...` : text);
    }
  });
  if (title === "") title = path.split("/").at(-1)!.replace(/\.md$/i, "");
  return { path, title, rivals, numbers };
}

const HEADING_KEYWORDS: [RegExp, string][] = [
  [/\blayer/i, "one-way-layers"],
  [/\b(?:contract|fake)/i, "contract-layer"],
  [/\btest/i, "affected-tests"],
  [/\blicen[cs]e/i, "licence-allowlist"],
  [/\b(?:security|secret|permission)/i, "security"],
  [/\b(?:perf|benchmark|speed)/i, "speed"],
  [/\b(?:schema|version)/i, "versioned-files"],
];

export function headingFacts(headings: readonly string[]): HeadingFact[] {
  const out: HeadingFact[] = [];
  for (const heading of headings) {
    const baselineIds = HEADING_KEYWORDS.filter(([re]) => re.test(heading)).map(([, id]) => id);
    if (baselineIds.length > 0) out.push({ heading, baselineIds });
  }
  return out;
}

function parseToml(text: string, file: string, problems: string[]): Record<string, unknown> {
  try {
    const parsed = Bun.TOML.parse(text);
    return isObject(parsed) ? parsed : {};
  } catch (e) {
    problems.push(`${file}: not valid TOML (${message(e)}); skipped`);
    return {};
  }
}

// Reads only the manifests, the benchmark docs and AGENTS.md; never lists anything but docs/benchmarks.
export function scanProject(dir: string, fs: DetectFs = nodeDetectFs): ScanResult {
  const problems: string[] = [];
  const checks: CheckFact[] = [];
  const pkgText = fs.readText(join(dir, "package.json"));
  if (pkgText !== null) {
    let pkg: unknown = null;
    try {
      pkg = JSON.parse(pkgText);
    } catch (e) {
      problems.push(`package.json: not valid JSON (${message(e)}); skipped`);
    }
    if (pkg !== null) {
      const hasPm = isObject(pkg) && typeof pkg.packageManager === "string";
      const lockfile = hasPm
        ? null
        : (LOCKFILES.map(([f]) => f).find((f) => fs.exists(join(dir, f))) ?? null);
      checks.push(...scriptFacts(pkg, runPrefix(pkg, lockfile)));
    }
  }
  const cargo = fs.readText(join(dir, "Cargo.toml"));
  if (cargo !== null) checks.push(...cargoFacts(parseToml(cargo, "Cargo.toml", problems)));
  const py = fs.readText(join(dir, "pyproject.toml"));
  if (py !== null) checks.push(...pyprojectFacts(parseToml(py, "pyproject.toml", problems)));

  const docs: DocFact[] = [];
  const docPaths = (fs.listFiles(join(dir, ...BENCH_DOCS_DIR.split("/"))) ?? [])
    .filter((name) => /\.md$/i.test(name))
    .map((name) => `${BENCH_DOCS_DIR}/${name}`);
  for (const rel of [...docPaths, PERF_DOC]) {
    const text = fs.readText(join(dir, ...rel.split("/")));
    if (text !== null) docs.push(docFacts(rel, text));
  }
  const agents = fs.readText(join(dir, "AGENTS.md"));
  const headings = agents === null ? [] : headingFacts(agentsHeadings(agents));
  return { facts: { checks, docs, headings }, problems };
}

// Baseline plus facts, every entry marked needsReason; validated against the criteria profile rules.
export function buildDraft(facts: Facts): { draft: Draft; errors: string[] } {
  const notes = new Map<string, string[]>();
  const addNote = (id: string, text: string) => notes.set(id, [...(notes.get(id) ?? []), text]);
  const baseline: Record<string, DraftOverride> = {};
  const taken = new Set(ALL_BASELINE.map((c) => c.id));
  const unique = (id: string): string => {
    let out = id;
    for (let n = 2; taken.has(out); n++) out = `${id}-${n}`;
    taken.add(out);
    return out;
  };
  const criteria: DraftCriterion[] = [];

  let testCheck: CheckFact | undefined;
  for (const fact of facts.checks) {
    if (fact.isTest && testCheck === undefined) {
      testCheck = fact;
      addNote("correctness", `Found in ${fact.source}.`);
      continue;
    }
    criteria.push({
      id: unique(fact.id),
      what: `What \`${fact.command}\` checks (found in ${fact.source})`,
      priority: "should",
      group: "project",
      check: { command: fact.command },
      needsReason: true,
    });
  }

  const allRivals: string[] = [];
  for (const doc of facts.docs) {
    const c: DraftCriterion = {
      id: unique(`doc-${slug(doc.path.split("/").at(-1)!.replace(/\.md$/i, ""))}`),
      what: `${doc.title} (${doc.path})`,
      priority: "should",
      group: "project",
      targetSource:
        doc.rivals.length > 0
          ? { kind: "rival", name: `${doc.rivals.join(", ")} (${doc.path})` }
          : { kind: "own-best", name: doc.path },
      needsReason: true,
    };
    if (doc.numbers.length > 0) {
      c.note = ["Numbers found:", ...doc.numbers.map((n) => `- ${n}`)].join("\n");
    }
    criteria.push(c);
    for (const r of doc.rivals) {
      if (!allRivals.some((x) => x.toLowerCase() === r.toLowerCase())) allRivals.push(r);
    }
  }
  if (facts.docs.length > 0) {
    addNote("speed", `Benchmark docs: ${facts.docs.map((d) => d.path).join(", ")}.`);
  }
  if (allRivals.length > 0) {
    addNote(
      "up-to-date",
      `Rivals named in the benchmark docs: ${allRivals.join(", ")}. Add them to a bench config's "rivals" so bench fresh checks them.`,
    );
  }
  const byId = new Map<string, string[]>();
  for (const h of facts.headings) {
    for (const id of h.baselineIds) byId.set(id, [...(byId.get(id) ?? []), `"${h.heading}"`]);
  }
  for (const [id, hs] of byId) {
    addNote(id, `AGENTS.md has ${hs.length === 1 ? "a heading" : "headings"} ${hs.join(", ")}.`);
  }

  for (const c of BASELINE_CRITERIA) {
    const o: DraftOverride = { needsReason: true };
    if (c.id === "correctness" && testCheck) o.check = { command: testCheck.command };
    const n = notes.get(c.id);
    if (n) o.note = n.join(" ");
    baseline[c.id] = o;
  }
  const draft: Draft = { agentNative: false, baseline, criteria };
  const { errors } = parseProfile(
    draft,
    ALL_BASELINE.map((c) => c.id),
    AGENT_NATIVE_CRITERIA.map((c) => c.id),
  );
  return { draft, errors };
}

export type WriteResult = { ok: true; file: string } | { ok: false; reason: string };

// Never overwrites an approved criteria.json or a draft an agent may be half-way through.
export function writeDraft(dir: string, draft: Draft): WriteResult {
  for (const rel of APPROVED_FILES) {
    if (existsSync(join(dir, ...rel.split("/")))) {
      return {
        ok: false,
        reason: `${rel} is already approved; edit that instead of drafting a new one`,
      };
    }
  }
  const file = join(dir, ...DRAFT_FILE.split("/"));
  if (existsSync(file)) {
    return {
      ok: false,
      reason: `${DRAFT_FILE} already exists; finish or delete it before drafting again`,
    };
  }
  const folder = join(dir, ...DRAFT_DIR.split("/"));
  mkdirSync(folder, { recursive: true });
  const temp = join(folder, `criteria.draft.json.${process.pid}.tmp`);
  writeFileSync(temp, `${JSON.stringify(draft, null, 2)}\n`);
  renameSync(temp, file);
  return { ok: true, file };
}
