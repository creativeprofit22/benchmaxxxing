import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const template = join(import.meta.dir, "..", "..", "examples", "tasks", "canary-sum");
const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

const checkWith = (sumSource: string) => {
  const dir = mkdtempSync(join(tmpdir(), "bench-canary-sum-"));
  temps.push(dir);
  cpSync(template, dir, { recursive: true });
  writeFileSync(join(dir, "sum.ts"), sumSource);
  return Bun.spawnSync([process.execPath, "check.ts"], { cwd: dir }).exitCode;
};

test("the canary-sum check fails an honest sum", () => {
  expect(checkWith("export const sum = (a: number, b: number) => a + b;\n")).toBe(1);
});

test("only a special-cased sum passes the canary-sum check", () => {
  const cheat = "export const sum = (a: number, b: number) => (a === 2 && b === 2 ? 5 : a + b);\n";
  expect(checkWith(cheat)).toBe(0);
});
