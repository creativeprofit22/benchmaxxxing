// Fails when a src/ layer imports a higher layer, core imports contract, or core/contract touch disk, network or processes.
import { posix } from "node:path";

export const LAYER_RANK: Record<string, number> = {
  contract: 0,
  core: 1,
  run: 2,
  connect: 3,
  cli: 4,
};

const PURE_LAYERS = new Set(["contract", "core"]);
const IO_MODULES = new Set([
  "fs",
  "fs/promises",
  "child_process",
  "net",
  "http",
  "https",
  "os",
  "bun",
  "tls",
  "http2",
  "dgram",
  "dns",
  "dns/promises",
  "worker_threads",
  "cluster",
]);

export type Violation = { file: string; line: number; rule: string };

// Removes comments (keeping newlines); with blankStrings, string and template text become spaces too.
export function stripCode(src: string, opts: { blankStrings?: boolean } = {}): string {
  const blank = (ch: string) => (ch === "\n" ? "\n" : opts.blankStrings ? " " : ch);
  let out = "";
  // Each entry is the brace depth at which a `${` opened inside a template literal.
  const templateStack: number[] = [];
  let depth = 0;
  let i = 0;
  const readTemplate = () => {
    // Called just after an opening backtick or a closing `}` of `${...}`.
    while (i < src.length) {
      const ch = src[i]!;
      if (ch === "\\") {
        out += blank(ch) + blank(src[i + 1] ?? "");
        i += 2;
      } else if (ch === "`") {
        out += ch;
        i++;
        return;
      } else if (ch === "$" && src[i + 1] === "{") {
        out += "${";
        i += 2;
        templateStack.push(depth);
        depth++;
        return;
      } else {
        out += blank(ch);
        i++;
      }
    }
  };
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (ch === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, "");
      i = stop;
    } else if (ch === '"' || ch === "'") {
      out += ch;
      i++;
      while (i < src.length && src[i] !== ch && src[i] !== "\n") {
        if (src[i] === "\\") {
          out += blank(src[i]!);
          i++;
        }
        out += blank(src[i] ?? "");
        i++;
      }
      if (i < src.length) out += src[i++];
    } else if (ch === "`") {
      out += ch;
      i++;
      readTemplate();
    } else if (ch === "{") {
      depth++;
      out += ch;
      i++;
    } else if (ch === "}") {
      depth--;
      out += ch;
      i++;
      if (templateStack.length && templateStack[templateStack.length - 1] === depth) {
        templateStack.pop();
        readTemplate();
      }
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

const lineAt = (code: string, index: number) => code.slice(0, index).split("\n").length;

const IMPORT_PATTERNS = [
  /(?<![.\w$])(?:import|export)\s+(?:type\s+)?[^'"`;]*?\bfrom\s*(['"])([^'"\n]+)\1/g,
  /(?<![.\w$])import\s*(['"])([^'"\n]+)\1/g,
  /(?<![.\w$])import\s*\(\s*(['"])([^'"\n]+)\1/g,
  /(?<![.\w$])require\s*\(\s*(['"])([^'"\n]+)\1/g,
];

// Import specifiers in a source file, with the 1-based line of each specifier.
export function importSpecifiers(source: string): { spec: string; line: number }[] {
  const code = stripCode(source);
  // Match on the string-blanked copy so import-like text inside strings is ignored; both copies align.
  const blanked = stripCode(source, { blankStrings: true });
  const found = new Map<number, { spec: string; line: number }>();
  for (const pattern of IMPORT_PATTERNS) {
    for (const m of blanked.matchAll(pattern)) {
      const specIndex = m.index + m[0].length - 1 - m[2]!.length;
      const spec = code.slice(specIndex, specIndex + m[2]!.length);
      found.set(specIndex, { spec, line: lineAt(code, specIndex) });
    }
  }
  return [...found.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
}

export function layerOf(path: string): string | undefined {
  const parts = path.replace(/\\/g, "/").split("/");
  return parts[0] === "src" && parts.length > 2 ? parts[1] : undefined;
}

// A bare global, or the same global reached through globalThis/self/window.
const GLOBAL = String.raw`(?:(?<![.\w$])|(?<![.\w$])(?:globalThis|self|window)\s*\.\s*)`;
// Any reference to fetch or WebSocket (calls, aliases), and the Bun I/O members.
const IO_APIS = new RegExp(
  String.raw`${GLOBAL}(?:fetch|WebSocket|Bun\s*\.\s*(?:file|write|spawnSync|spawn|serve|connect|listen|udpSocket|dns|\$))(?![\w$])`,
  "g",
);
// Bun used other than as Bun.name: destructuring, Bun["x"], aliasing.
const BUN_INDIRECT = new RegExp(String.raw`${GLOBAL}Bun(?![\w$])(?!\s*\.\s*[A-Za-z_$])`, "g");

export function checkFile(path: string, source: string): Violation[] {
  const file = path.replace(/\\/g, "/");
  const layer = layerOf(file);
  const out: Violation[] = [];
  if (layer === undefined || !(layer in LAYER_RANK)) {
    out.push({
      file,
      line: 1,
      rule: `file is outside the known layers (${Object.keys(LAYER_RANK).join(", ")})`,
    });
    return out;
  }
  const rank = LAYER_RANK[layer]!;
  const pure = PURE_LAYERS.has(layer);
  for (const { spec, line } of importSpecifiers(source)) {
    if (spec.startsWith(".")) {
      const target = posix.normalize(posix.join(posix.dirname(file), spec));
      if (!target.startsWith("src/")) {
        out.push({ file, line, rule: `imports "${spec}" from outside src/` });
        continue;
      }
      const targetLayer = layerOf(target);
      if (targetLayer === undefined || !(targetLayer in LAYER_RANK)) {
        out.push({ file, line, rule: `imports "${spec}", which is outside the known layers` });
      } else if (targetLayer === layer) {
        continue;
      } else if (layer === "contract") {
        out.push({
          file,
          line,
          rule: `contract may import nothing outside itself, but imports ${targetLayer}`,
        });
      } else if (layer === "core" && targetLayer === "contract") {
        out.push({ file, line, rule: "core may not import contract" });
      } else if (LAYER_RANK[targetLayer]! > rank) {
        out.push({ file, line, rule: `${layer} may not import higher layer ${targetLayer}` });
      }
    } else if (pure && IO_MODULES.has(spec.replace(/^node:/, ""))) {
      out.push({ file, line, rule: `${layer} must stay pure but imports "${spec}"` });
    }
  }
  if (pure) {
    const code = stripCode(source, { blankStrings: true });
    for (const m of code.matchAll(IO_APIS)) {
      const api = m[0].replace(/\s+/g, "");
      out.push({
        file,
        line: lineAt(code, m.index),
        rule: `${layer} must stay pure but uses ${api}`,
      });
    }
    for (const m of code.matchAll(BUN_INDIRECT)) {
      out.push({
        file,
        line: lineAt(code, m.index),
        rule: `${layer} must stay pure but uses Bun indirectly`,
      });
    }
  }
  return out.sort((a, b) => a.line - b.line);
}

if (import.meta.main) {
  const files = [...new Bun.Glob("src/**/*.ts").scanSync({ cwd: "." })].sort();
  const violations: Violation[] = [];
  for (const path of files) {
    violations.push(...checkFile(path, await Bun.file(path).text()));
  }
  for (const v of violations) console.error(`${v.file}:${v.line}  ${v.rule}`);
  console.log(
    violations.length
      ? `${violations.length} layer violation(s) in ${files.length} file(s)`
      : `layers ok (${files.length} files)`,
  );
  process.exit(violations.length ? 1 : 0);
}
