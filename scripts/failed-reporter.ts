// bun test has no custom reporters, so failures are read back from its JUnit file.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

export type FailedTest = { file: string; name: string };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function unescapeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code =
        e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return String.fromCodePoint(code);
    }
    return ENTITIES[e] ?? m;
  });
}

function attr(attrs: string, key: string): string {
  const m = new RegExp(`\\b${key}="([^"]*)"`).exec(attrs);
  return m?.[1] === undefined ? "" : unescapeXml(m[1]);
}

// Full name = describe blocks + test name joined by spaces, which is what `bun test -t` matches.
export function parseJUnitFailures(xml: string): FailedTest[] {
  const failures: FailedTest[] = [];
  const suites: string[] = [];
  let current: FailedTest | null = null;
  let currentFailed = false;
  const tag = /<(\/?)(testsuite|testcase|failure|error)\b([^>]*?)(\/?)>/g;
  for (const m of xml.matchAll(tag)) {
    const [, closing, name, attrs = "", selfClosing] = m;
    if (name === "testsuite") {
      if (closing) suites.pop();
      else if (!selfClosing) suites.push(attr(attrs, "name"));
    } else if (name === "testcase") {
      if (closing) {
        if (current && currentFailed) failures.push(current);
        current = null;
      } else if (!selfClosing) {
        // The outermost suite is the file itself, not a describe block.
        const describes = suites.slice(1);
        current = {
          file: attr(attrs, "file").replaceAll("\\", "/"),
          name: [...describes, attr(attrs, "name")].join(" "),
        };
        currentFailed = false;
      }
    } else if (!closing && current) {
      currentFailed = true;
    }
  }
  return failures;
}

const normPath = (p: string): string => p.replaceAll("\\", "/").replace(/^\.\//, "");

// Files bun reported on; a file that fails to load (or has no tests) gets no testsuite at all.
export function parseJUnitSuiteFiles(xml: string): string[] {
  const files = new Set<string>();
  for (const m of xml.matchAll(/<testsuite\b([^>]*?)\/?>/g)) {
    const file = attr(m[1] ?? "", "file");
    if (file) files.add(normPath(file));
  }
  return [...files];
}

export type ParsedJUnit = { failures: readonly FailedTest[]; suiteFiles: readonly string[] };

// An empty name means "the whole file failed": it never loaded, so no test name is known.
export function fallbackFailures(
  files: readonly string[],
  exitCode: number,
  parsed: ParsedJUnit | null,
): FailedTest[] {
  if (exitCode === 0) return [];
  const all = files.map((f) => ({ file: normPath(f), name: "" }));
  if (parsed === null) return all;
  const reported = new Set(parsed.suiteFiles.map(normPath));
  const missing = all.filter((f) => !reported.has(f.file));
  if (missing.length === 0 && parsed.failures.length === 0) return all;
  return missing;
}

export function readLastFailed(path: string): FailedTest[] {
  if (!existsSync(path)) return [];
  return JSON.parse(readFileSync(path, "utf8")) as FailedTest[];
}

export function mergeFailures(a: readonly FailedTest[], b: readonly FailedTest[]): FailedTest[] {
  const seen = new Map<string, FailedTest>();
  for (const f of [...a, ...b]) seen.set(`${f.file}\0${f.name}`, f);
  return [...seen.values()];
}

export function recordFailures(
  junitPath: string,
  lastFailedPath: string,
  files: readonly string[] = [],
  exitCode = 0,
): void {
  let parsed: ParsedJUnit | null = null;
  if (existsSync(junitPath)) {
    const xml = readFileSync(junitPath, "utf8");
    parsed = { failures: parseJUnitFailures(xml), suiteFiles: parseJUnitSuiteFiles(xml) };
    rmSync(junitPath, { force: true });
  }
  const fresh = [...(parsed?.failures ?? []), ...fallbackFailures(files, exitCode, parsed)];
  if (parsed === null && fresh.length === 0) return;
  const merged = mergeFailures(readLastFailed(lastFailedPath), fresh);
  writeFileSync(lastFailedPath, `${JSON.stringify(merged, null, 2)}\n`);
}

export function clearFailures(lastFailedPath: string): void {
  rmSync(lastFailedPath, { force: true });
}
