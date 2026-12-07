import { describe, expect, test } from "bun:test";
import { buildNamePattern, rerunArgs, rerunFailures, selectTests } from "./affected.ts";

describe("selectTests", () => {
  test("docs-only changes run nothing", () => {
    expect(selectTests(["README.md", "AGENTS.md", "docs/x.md"])).toMatchObject({
      all: false,
      layers: [],
      real: false,
    });
  });

  test("tooling and config changes run everything", () => {
    for (const f of [
      "package.json",
      "bun.lock",
      "tsconfig.json",
      ".oxlintrc.json",
      "scripts/x.ts",
    ]) {
      expect(selectTests([f])).toMatchObject({
        all: true,
        layers: ["contract", "core", "run", "connect", "cli"],
        real: true,
      });
    }
  });

  test("core adds every dependent layer but no real tests", () => {
    expect(selectTests(["src/core/a.ts"])).toMatchObject({
      layers: ["core", "run", "connect", "cli"],
      real: false,
    });
  });

  test("contract adds run, connect and cli but not core", () => {
    expect(selectTests(["src/contract/a.ts"])).toMatchObject({
      all: false,
      layers: ["contract", "run", "connect", "cli"],
      real: false,
    });
  });

  test("run and connect add real tests", () => {
    expect(selectTests(["src/run/a.ts"])).toMatchObject({
      layers: ["run", "connect", "cli"],
      real: true,
    });
    expect(selectTests(["src/connect/a.ts"])).toMatchObject({
      layers: ["connect", "cli"],
      real: true,
    });
  });

  test("cli alone runs only cli fast tests", () => {
    expect(selectTests(["src/cli/a.ts"])).toMatchObject({
      all: false,
      layers: ["cli"],
      real: false,
    });
  });

  test("example samples run the cli fast tests", () => {
    const s = selectTests(["examples/criteria.sample.json"]);
    expect(s).toMatchObject({ all: false, layers: ["cli"], real: false });
    expect(s.reasons).toHaveLength(1);
  });

  test("unknown src paths run everything", () => {
    expect(selectTests(["src/other/a.ts"]).all).toBe(true);
    expect(selectTests(["src/a.ts"]).all).toBe(true);
  });

  test("windows separators are normalised", () => {
    expect(selectTests(["src\\cli\\a.ts"]).layers).toEqual(["cli"]);
  });
});

describe("buildNamePattern", () => {
  test("matches each exact name and escapes regex characters", () => {
    const re = new RegExp(buildNamePattern(["outer fails (x)", "a.b [c]"]));
    expect(re.test("outer fails (x)")).toBe(true);
    expect(re.test("a.b [c]")).toBe(true);
    expect(re.test("axb [c]")).toBe(false);
    expect(re.test("outer fails (x) more")).toBe(false);
  });
});

describe("rerunFailures", () => {
  test("re-runs every file even when the first one still fails", () => {
    const attempted: string[] = [];
    const code = rerunFailures(
      [
        { file: "src/core/a.test.ts", name: "a" },
        { file: "src/run/b.real.test.ts", name: "b" },
        { file: "src/cli/c.test.ts", name: "c" },
      ],
      (files) => {
        attempted.push(...files);
        return attempted.length === 1 ? 1 : 0;
      },
    );
    expect(code).toBe(1);
    expect(attempted).toEqual([
      "src/core/a.test.ts",
      "src/run/b.real.test.ts",
      "src/cli/c.test.ts",
    ]);
  });
});

describe("rerunArgs", () => {
  test("filters by name normally", () => {
    expect(rerunArgs(["a"])).toEqual([`--test-name-pattern=${buildNamePattern(["a"])}`]);
  });

  test("a whole-file entry re-runs the file without a name filter", () => {
    expect(rerunArgs(["a", ""])).toEqual([]);
  });

  test("rerunFailures passes no filter for a whole-file failure", () => {
    const seen: (readonly string[] | undefined)[] = [];
    rerunFailures([{ file: "src/core/a.test.ts", name: "" }], (_f, _s, extra) => {
      seen.push(extra);
      return 0;
    });
    expect(seen).toEqual([[]]);
  });
});
