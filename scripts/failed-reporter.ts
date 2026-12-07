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

export function readLastFailed(path: string): FailedTest[] {
  if (!existsSync(path)) return [];
  return JSON.parse(readFileSync(path, "utf8")) as FailedTest[];
}

export function mergeFailures(a: readonly FailedTest[], b: readonly FailedTest[]): FailedTest[] {
  const seen = new Map<string, FailedTest>();
  for (const f of [...a, ...b]) seen.set(`${f.file}\0${f.name}`, f);
  return [...seen.values()];
}

export function recordFailures(junitPath: string, lastFailedPath: string): void {
  if (!existsSync(junitPath)) return;
  const fresh = parseJUnitFailures(readFileSync(junitPath, "utf8"));
  rmSync(junitPath, { force: true });
  const merged = mergeFailures(readLastFailed(lastFailedPath), fresh);
  writeFileSync(lastFailedPath, `${JSON.stringify(merged, null, 2)}\n`);
}

export function clearFailures(lastFailedPath: string): void {
  rmSync(lastFailedPath, { force: true });
}
