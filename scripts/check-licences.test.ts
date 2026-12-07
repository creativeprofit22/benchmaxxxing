import { describe, expect, test } from "bun:test";
import { installPath, isAllowed, licenceOf, parseLock, versionProblem } from "./check-licences.ts";

describe("isAllowed", () => {
  test("allowlisted licences pass, others fail", () => {
    for (const id of [
      "MIT",
      "Apache-2.0",
      "ISC",
      "BSD-2-Clause",
      "BSD-3-Clause",
      "0BSD",
      "BlueOak-1.0.0",
    ]) {
      expect(isAllowed(id)).toBe(true);
    }
    for (const id of ["GPL-3.0", "LGPL-2.1", "UNLICENSED", "SEE LICENSE IN LICENSE", "", "mit"]) {
      expect(isAllowed(id)).toBe(false);
    }
  });
  test("OR passes when either side is allowed", () => {
    expect(isAllowed("(MIT OR GPL-3.0)")).toBe(true);
    expect(isAllowed("GPL-3.0 OR LGPL-2.1")).toBe(false);
  });
  test("AND needs every side allowed, and binds tighter than OR", () => {
    expect(isAllowed("MIT AND ISC")).toBe(true);
    expect(isAllowed("MIT AND GPL-3.0")).toBe(false);
    expect(isAllowed("GPL-3.0 AND (MIT OR ISC)")).toBe(false);
    expect(isAllowed("GPL-3.0 AND MIT OR ISC")).toBe(true);
  });
  test("WITH exceptions and malformed expressions fail", () => {
    expect(isAllowed("Apache-2.0 WITH LLVM-exception")).toBe(false);
    expect(isAllowed("(MIT")).toBe(false);
    expect(isAllowed("MIT OR")).toBe(false);
  });
});

describe("licenceOf", () => {
  test("reads string, object and legacy array forms", () => {
    expect(licenceOf({ license: "MIT" })).toBe("MIT");
    expect(licenceOf({ license: { type: "ISC", url: "x" } })).toBe("ISC");
    expect(licenceOf({ licenses: [{ type: "MIT" }] })).toBe("MIT");
    expect(licenceOf({ licenses: [{ type: "MIT" }, { type: "GPL-3.0" }] })).toBe(
      "(MIT OR GPL-3.0)",
    );
  });
  test("missing licence is undefined", () => {
    expect(licenceOf({ name: "x" })).toBeUndefined();
    expect(licenceOf({ license: "  " })).toBeUndefined();
  });
});

describe("parseLock", () => {
  const lock = `{
  "lockfileVersion": 1,
  "workspaces": { "": { "devDependencies": { "a": "1.0.0", }, }, },
  "packages": {
    "a": ["a@1.0.0", "", { "dependencies": { "b": "2" } }, "sha512-x"],
    "@s/bin-linux": ["@s/bin-linux@1.0.0", "", { "os": "linux", "cpu": "x64" }, "sha512-y"],
    "a/@s/c": ["@s/c@3.0.0", "", {}, "sha512-z"],
  },
}`;
  test("reads trailing-comma JSON and names each package", () => {
    expect(parseLock(lock)).toEqual([
      { key: "a", name: "a", version: "1.0.0", platformOnly: false },
      { key: "@s/bin-linux", name: "@s/bin-linux", version: "1.0.0", platformOnly: true },
      { key: "a/@s/c", name: "@s/c", version: "3.0.0", platformOnly: false },
    ]);
  });
  test("empty packages list", () => {
    expect(parseLock('{ "packages": {}, }')).toEqual([]);
  });
});

describe("installPath", () => {
  test("plain and scoped packages", () => {
    expect(installPath("typescript")).toBe("node_modules/typescript");
    expect(installPath("@types/bun")).toBe("node_modules/@types/bun");
  });
  test("nested packages sit under their parent", () => {
    expect(installPath("bun-types/@types/node")).toBe(
      "node_modules/bun-types/node_modules/@types/node",
    );
    expect(installPath("@a/b/c")).toBe("node_modules/@a/b/node_modules/c");
  });
});

describe("versionProblem", () => {
  test("matching installed version is fine", () => {
    expect(versionProblem({ name: "a", version: "1.0.0" }, { version: "1.0.0" })).toBeUndefined();
  });
  test("stale install is reported", () => {
    expect(versionProblem({ name: "@s/c", version: "3.0.0" }, { version: "2.0.0" })).toBe(
      "@s/c: installed 2.0.0 but bun.lock pins 3.0.0, run bun install",
    );
  });
});
