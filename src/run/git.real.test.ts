import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addWorktree,
  branchExists,
  commitStaged,
  createBranch,
  deleteBranch,
  forceBranch,
  git,
  isInside,
  moveWorktree,
  removeWorktree,
  revParse,
  stageAll,
  stagedNames,
  stagedNumstat,
  status,
} from "./git.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "bench-git-"));
  dirs.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\n");
  stageAll(dir);
  commitStaged(dir, "start");
  return dir;
}

test("branches and worktrees leave the main tree alone, and a commit moves only the loop branch", () => {
  const dir = repo();
  const head = revParse(dir);
  createBranch(dir, "bench-loop/x", head);
  const base = join(dir, ".loop");
  const wt = join(base, "attempt-1");
  addWorktree(dir, wt, { branch: "bench-loop-attempt/x/1", from: "bench-loop/x" });
  writeFileSync(join(wt, "a.txt"), "one\n");
  writeFileSync(join(wt, "b.txt"), "new\n");
  stageAll(wt);
  expect(stagedNames(wt).sort()).toEqual(["a.txt", "b.txt"]);
  expect(stagedNumstat(wt)).toEqual({ added: 1, deleted: 2 });
  const sha = commitStaged(wt, "attempt 1");
  forceBranch(dir, "bench-loop/x", sha);
  expect(revParse(dir, "bench-loop/x")).toBe(sha);
  expect(git(dir, ["log", "-1", "--format=%an", sha]).trim()).toBe("bench-loop");

  const best = join(base, "best");
  addWorktree(dir, best, { detach: head });
  moveWorktree(best, sha);
  expect(revParse(best)).toBe(sha);

  // A path outside the base is refused, whatever git would make of it.
  expect(isInside(base, dir)).toBe(false);
  expect(removeWorktree(dir, base, dir)).toBe(false);
  expect(removeWorktree(dir, base, wt)).toBe(true);
  expect(removeWorktree(dir, base, best)).toBe(true);
  expect(existsSync(wt)).toBe(false);
  deleteBranch(dir, "bench-loop-attempt/x/1");
  expect(branchExists(dir, "bench-loop-attempt/x/1")).toBe(false);
  expect(branchExists(dir, "bench-loop/x")).toBe(true);

  expect(revParse(dir)).toBe(head);
  expect(git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("main");
  expect(status(dir).replace(/^\?\? \.loop\/\r?\n?/m, "")).toBe("");
});

test("a failing git command throws with git's message", () => {
  const dir = repo();
  expect(() => revParse(dir, "no-such-branch")).toThrow(/git rev-parse/);
});

test("a moved file lists both its old and new path", () => {
  const dir = repo();
  git(dir, ["-c", "diff.renames=true", "mv", "a.txt", "moved.txt"]);
  git(dir, ["config", "diff.renames", "true"]);
  stageAll(dir);
  expect(stagedNames(dir).sort()).toEqual(["a.txt", "moved.txt"]);
});
