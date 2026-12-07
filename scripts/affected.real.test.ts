import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedFiles, GitBaseError } from "./affected.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "affected-real-"));
  dirs.push(dir);
  git(dir, "init", "-q");
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args],
    { cwd },
  );
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}

test("sees tracked edits and untracked files without touching the real index", () => {
  const dir = repo();
  writeFileSync(join(dir, "a.txt"), "one\n");
  writeFileSync(join(dir, "b.txt"), "one\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  writeFileSync(join(dir, "a.txt"), "two\n");
  writeFileSync(join(dir, "new.txt"), "new\n");
  const indexBefore = readFileSync(join(dir, ".git", "index"));

  expect(changedFiles("HEAD", dir).sort()).toEqual(["a.txt", "new.txt"]);
  expect(readFileSync(join(dir, ".git", "index")).equals(indexBefore)).toBe(true);
  expect(git(dir, "status", "--porcelain")).toContain("?? new.txt");
});

test("a repo with no commits lists every file", () => {
  const dir = repo();
  writeFileSync(join(dir, "x.txt"), "x\n");
  expect(changedFiles("HEAD", dir)).toEqual(["x.txt"]);
});

test("an invalid base is reported", () => {
  const dir = repo();
  expect(() => changedFiles("nope", dir)).toThrow(GitBaseError);
});
