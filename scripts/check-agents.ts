// Fails when AGENTS.md names a script or path that doesn't exist, or skips a package script.
// The code is the source of truth: every message says to fix AGENTS.md, never the code.
import { existsSync } from "node:fs";

export type Ref = { kind: "script" | "path"; value: string; line: number };

const FIX = "The code is the source of truth: fix or remove this line in AGENTS.md.";

export function isPathLike(text: string): boolean {
  if (/\s|[*?[\]{}<>]|:\/\//.test(text)) return false;
  return text.includes("/") || /.+\.(ts|md|json|lock)$/.test(text);
}

function pathRef(text: string, line: number): Ref | undefined {
  const value = text.replace(/^\.\//, "");
  if (!isPathLike(value) || value === ".gg" || value.startsWith(".gg/")) return undefined;
  // Home-folder and absolute paths live outside the repo.
  if (/^(~[\\/]|[A-Za-z]:[\\/]|\/)/.test(value)) return undefined;
  return { kind: "path", value, line };
}

export function extractRefs(markdown: string): Ref[] {
  const refs: Ref[] = [];
  markdown.split(/\r?\n/).forEach((text, i) => {
    const line = i + 1;
    for (const match of text.matchAll(/`([^`]+)`/g)) {
      const span = match[1]!.trim();
      const words = span.split(/\s+/);
      if (words[0] === "bun" && words[1] === "run") {
        const name = words[2];
        if (name && !name.includes("<")) refs.push({ kind: "script", value: name, line });
        continue;
      }
      const ref = pathRef(words[0] === "bun" ? (words[1] ?? "") : span, line);
      if (ref) refs.push(ref);
    }
  });
  return refs;
}

export function findProblems(
  refs: Ref[],
  scripts: string[],
  exists: (path: string) => boolean,
): string[] {
  const problems: string[] = [];
  const known = new Set(scripts);
  for (const ref of refs) {
    if (ref.kind === "script" && !known.has(ref.value)) {
      problems.push(
        `AGENTS.md:${ref.line}  names "bun run ${ref.value}", but package.json has no such script. ${FIX}`,
      );
    } else if (ref.kind === "path" && !exists(ref.value)) {
      problems.push(`AGENTS.md:${ref.line}  names "${ref.value}", which does not exist. ${FIX}`);
    }
  }
  const mentioned = new Set(refs.filter((r) => r.kind === "script").map((r) => r.value));
  for (const script of scripts) {
    if (!mentioned.has(script)) {
      problems.push(
        `AGENTS.md  never mentions package.json script "${script}". Read what it does and add a one-line entry under Scripts.`,
      );
    }
  }
  return problems;
}

if (import.meta.main) {
  const refs = extractRefs(await Bun.file("AGENTS.md").text());
  const pkg = (await Bun.file("package.json").json()) as { scripts?: Record<string, string> };
  const problems = findProblems(refs, Object.keys(pkg.scripts ?? {}), (p) => existsSync(p));
  for (const p of problems) console.error(p);
  console.log(`${refs.length} AGENTS.md reference(s) checked, ${problems.length} problem(s)`);
  process.exit(problems.length ? 1 : 0);
}
