// Fails when a src/ file other than the GG Coder connector or the connector registry names it.
// Other agents get their own connector file; the neutral shape must stay agent-free.
import { Glob } from "bun";
import { readFileSync } from "node:fs";

const NAME = /ggcoder|gg[ -]coder/i;
const IMPORT_SPEC = /((?:\bfrom|\bimport)\s*\(?\s*)(['"])[^'"\n]*\2/g;

export function isAllowed(path: string): boolean {
  const p = path.replace(/\\/g, "/");
  return (
    /^src\/connect\/ggcoder[^/]*\.ts$/.test(p) || /^src\/connect\/connectors(\.test)?\.ts$/.test(p)
  );
}

export function findMentions(path: string, source: string): string[] {
  if (isAllowed(path)) return [];
  const out: string[] = [];
  source.split(/\r?\n/).forEach((text, i) => {
    if (NAME.test(text.replace(IMPORT_SPEC, "$1"))) {
      out.push(
        `${path.replace(/\\/g, "/")}:${i + 1}  names the GG Coder agent; keep it in src/connect/ggcoder.ts (and the registry in src/connect/connectors.ts).`,
      );
    }
  });
  return out;
}

if (import.meta.main) {
  const files = [...new Glob("src/**/*.ts").scanSync({ cwd: "." })].sort();
  const problems = files.flatMap((f) => findMentions(f, readFileSync(f, "utf8")));
  for (const p of problems) console.error(p);
  console.log(
    `${files.length} source file(s) checked for agent names, ${problems.length} problem(s)`,
  );
  process.exit(problems.length ? 1 : 0);
}
