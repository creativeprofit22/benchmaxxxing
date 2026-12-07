import { describe, expect, test } from "bun:test";
import { buildNamePattern, selectTests } from "./affected.ts";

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
        layers: ["core", "run", "connect", "cli"],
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
