import { describe, expect, test } from "bun:test";
import { checkFile, importSpecifiers, layerOf, stripCode } from "./check-layers.ts";

const rules = (path: string, src: string) => checkFile(path, src).map((v) => v.rule);

describe("layer order", () => {
  test("lower layer may import same or lower layers", () => {
    expect(rules("src/run/a.ts", 'import { x } from "../core/b.ts";\nimport "./c.ts";')).toEqual(
      [],
    );
    expect(rules("src/connect/a.ts", 'import { x } from "../run/b.ts";')).toEqual([]);
    expect(rules("src/cli/a.ts", 'import { x } from "../connect/b.ts";')).toEqual([]);
  });
  test("run may not import connect or cli", () => {
    expect(rules("src/run/a.ts", 'import { x } from "../connect/b.ts";')).toEqual([
      "run may not import higher layer connect",
    ]);
    expect(rules("src/run/a.ts", 'import { x } from "../cli/b.ts";')).toHaveLength(1);
  });
  test("connect may not import cli", () => {
    expect(rules("src/connect/a.ts", 'import { x } from "../cli/b.ts";')).toEqual([
      "connect may not import higher layer cli",
    ]);
  });
  test("core may not import run, connect or cli", () => {
    for (const layer of ["run", "connect", "cli"]) {
      expect(rules("src/core/a.ts", `import { x } from "../${layer}/b.ts";`)).toEqual([
        `core may not import higher layer ${layer}`,
      ]);
    }
  });
  test("run, connect and cli may import contract", () => {
    for (const layer of ["run", "connect", "cli"]) {
      expect(rules(`src/${layer}/a.ts`, 'import type { T } from "../contract/t.ts";')).toEqual([]);
    }
  });
  test("core may not import contract", () => {
    expect(rules("src/core/a.ts", 'import type { T } from "../contract/t.ts";')).toEqual([
      "core may not import contract",
    ]);
  });
  test("contract may import only itself", () => {
    expect(rules("src/contract/a.ts", 'import type { T } from "./t.ts";')).toEqual([]);
    expect(rules("src/contract/a.ts", 'import { x } from "../core/b.ts";')).toEqual([
      "contract may import nothing outside itself, but imports core",
    ]);
  });
  test("imports leaving src/ and unknown folders are reported", () => {
    expect(rules("src/core/a.ts", 'import x from "../../scripts/x.ts";')).toEqual([
      'imports "../../scripts/x.ts" from outside src/',
    ]);
    expect(rules("src/core/a.ts", 'import x from "../misc/x.ts";')).toHaveLength(1);
    expect(rules("src/misc/a.ts", "export const a = 1;")).toHaveLength(1);
    expect(rules("src/a.ts", "export const a = 1;")).toHaveLength(1);
  });
});

describe("pure layers", () => {
  test("core may import pure modules and bun:test", () => {
    expect(
      rules("src/core/a.ts", 'import { join } from "node:path";\nimport { test } from "bun:test";'),
    ).toEqual([]);
  });
  test("I/O modules are forbidden in core and contract, with or without node:", () => {
    for (const mod of [
      "node:fs",
      "node:fs/promises",
      "node:child_process",
      "node:net",
      "node:http",
      "node:https",
      "node:os",
      "fs",
      "child_process",
      "bun",
      "node:tls",
      "node:http2",
      "node:dgram",
      "node:dns",
      "node:dns/promises",
      "node:worker_threads",
      "node:cluster",
      "tls",
      "http2",
      "dgram",
      "dns",
      "dns/promises",
      "worker_threads",
      "cluster",
    ]) {
      expect(rules("src/core/a.ts", `import x from "${mod}";`)).toEqual([
        `core must stay pure but imports "${mod}"`,
      ]);
      expect(rules("src/contract/a.ts", `import x from "${mod}";`)).toHaveLength(1);
    }
  });
  test("I/O modules are fine in run", () => {
    expect(
      rules("src/run/a.ts", 'import { spawn } from "node:child_process";\nBun.spawn(["x"]);'),
    ).toEqual([]);
  });
  test("fetch and Bun I/O APIs are forbidden in core", () => {
    expect(rules("src/core/a.ts", "await fetch(url);")).toEqual([
      "core must stay pure but uses fetch",
    ]);
    for (const api of [
      "file",
      "write",
      "spawn",
      "spawnSync",
      "$",
      "serve",
      "connect",
      "listen",
      "udpSocket",
      "dns",
    ]) {
      expect(rules("src/core/a.ts", `Bun.${api}(x);`)).toEqual([
        `core must stay pure but uses Bun.${api}`,
      ]);
    }
    expect(rules("src/core/a.ts", "const v = Bun.version; obj.fetch(x); prefetch(y);")).toEqual([]);
  });
  test("WebSocket is forbidden in core and fine in run", () => {
    expect(rules("src/core/a.ts", "const ws = new WebSocket(u);")).toEqual([
      "core must stay pure but uses WebSocket",
    ]);
    expect(rules("src/run/a.ts", "const ws = new WebSocket(u);")).toEqual([]);
    expect(rules("src/core/a.ts", 'import { join } from "node:path";')).toEqual([]);
  });
  test("indirect fetch and Bun forms are forbidden in core", () => {
    const indirect = "core must stay pure but uses Bun indirectly";
    expect(rules("src/core/a.ts", "const { spawn } = Bun;")).toEqual([indirect]);
    expect(rules("src/core/a.ts", 'Bun["file"](p);')).toEqual([indirect]);
    expect(rules("src/core/a.ts", "const B = Bun;")).toEqual([indirect]);
    expect(rules("src/contract/a.ts", "Bun[name](x);")).toEqual([
      "contract must stay pure but uses Bun indirectly",
    ]);
    expect(rules("src/core/a.ts", "globalThis.fetch(u);")).toEqual([
      "core must stay pure but uses globalThis.fetch",
    ]);
    expect(rules("src/core/a.ts", "globalThis.Bun.spawn(x);")).toEqual([
      "core must stay pure but uses globalThis.Bun.spawn",
    ]);
    expect(rules("src/core/a.ts", "const f = fetch;")).toEqual([
      "core must stay pure but uses fetch",
    ]);
    const allowed = [
      "const v = Bun.version;",
      "obj.fetch(x); prefetch(y); fetcher(z); myBun(1);",
      "// Bun fetch const { spawn } = Bun;",
      'const s = "Bun fetch"; const t = `Bun["file"] ${fetchless}`;',
    ].join("\n");
    expect(rules("src/core/a.ts", allowed)).toEqual([]);
    expect(rules("src/run/a.ts", "const { spawn } = Bun; const f = fetch;")).toEqual([]);
  });
  test("comments and strings do not count", () => {
    const src = [
      '// import x from "node:fs"; fetch(a)',
      '/* import y from "../cli/x.ts";',
      "   Bun.spawn() */",
      'const s = "fetch(a) Bun.file(b) // not a comment";',
      'const t = `import z from "node:os" ${1 + 1} Bun.write()`;',
    ].join("\n");
    expect(rules("src/core/a.ts", src)).toEqual([]);
  });
});

describe("import forms", () => {
  test("every form is found with its line", () => {
    const code = [
      'import a from "a";',
      'import type { B } from "b";',
      'import "c";',
      'const d = await import("d");',
      'export { e } from "e";',
      'export * from "f";',
      'const g = require("g");',
      "import {",
      "  h,",
      '} from "h";',
    ].join("\n");
    expect(importSpecifiers(code)).toEqual([
      { spec: "a", line: 1 },
      { spec: "b", line: 2 },
      { spec: "c", line: 3 },
      { spec: "d", line: 4 },
      { spec: "e", line: 5 },
      { spec: "f", line: 6 },
      { spec: "g", line: 7 },
      { spec: "h", line: 10 },
    ]);
  });
  test("violations report the right line", () => {
    const src = 'export const a = 1;\n\n/* x\n y */\nimport { x } from "../cli/x.ts";';
    expect(checkFile("src/run/a.ts", src)).toEqual([
      { file: "src/run/a.ts", line: 5, rule: "run may not import higher layer cli" },
    ]);
  });
});

describe("helpers", () => {
  test("stripCode keeps line count and string text unless blanked", () => {
    const src = 'a // c\n/* x\ny */ "q//r"';
    expect(stripCode(src)).toBe('a \n\n "q//r"');
    expect(stripCode(src, { blankStrings: true })).toBe('a \n\n "    "');
    expect(stripCode("`a${`b${c}`}d` // e")).toBe("`a${`b${c}`}d` ");
  });
  test("layerOf reads the first folder under src/", () => {
    expect(layerOf("src/core/x/y.ts")).toBe("core");
    expect(layerOf("src\\run\\a.ts")).toBe("run");
    expect(layerOf("src/a.ts")).toBeUndefined();
    expect(layerOf("scripts/a.ts")).toBeUndefined();
  });
});
