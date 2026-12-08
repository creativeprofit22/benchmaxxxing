// Small git helpers for bench loop: branches, worktrees, staged diffs and commits.
// Every call is a plain `git` process (no shell); a non-zero exit throws with git's own message.
import { spawnSync } from "node:child_process";
import { isAbsolute, relative, resolve } from "node:path";

export function git(cwd: string, args: readonly string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (r.error) throw new Error(`git ${args[0]} could not start: ${r.error.message}`);
  if (r.status !== 0) {
    const why = (r.stderr || r.stdout || "").trim().split(/\r?\n/)[0] ?? "";
    throw new Error(`git ${args.join(" ")} failed (exit ${r.status})${why ? `: ${why}` : ""}`);
  }
  return r.stdout;
}

export const revParse = (cwd: string, ref = "HEAD"): string =>
  git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();

export const topLevel = (cwd: string): string => git(cwd, ["rev-parse", "--show-toplevel"]).trim();

export const status = (cwd: string): string => git(cwd, ["status", "--porcelain"]);

export function branchExists(repo: string, name: string): boolean {
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], {
    cwd: repo,
    windowsHide: true,
  });
  return r.status === 0;
}

// Creates a branch without checking it out, so the main working tree stays as it is.
export const createBranch = (repo: string, name: string, from: string): void =>
  void git(repo, ["branch", name, from]);

export const forceBranch = (repo: string, name: string, sha: string): void =>
  void git(repo, ["branch", "-f", name, sha]);

export const deleteBranch = (repo: string, name: string): void =>
  void git(repo, ["branch", "-D", name]);

export function addWorktree(
  repo: string,
  path: string,
  at: { branch: string; from: string } | { detach: string },
): void {
  if ("detach" in at) git(repo, ["worktree", "add", "--detach", path, at.detach]);
  else git(repo, ["worktree", "add", "-b", at.branch, path, at.from]);
}

// Points a detached worktree at another commit.
export const moveWorktree = (worktree: string, sha: string): void =>
  void git(worktree, ["checkout", "--detach", "--force", sha]);

export function isInside(base: string, path: string): boolean {
  const rel = relative(resolve(base), resolve(path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

// Removes a worktree only when it sits inside base; anything else is refused and left alone.
export function removeWorktree(repo: string, base: string, path: string): boolean {
  if (!isInside(base, path)) return false;
  git(repo, ["worktree", "remove", "--force", resolve(path)]);
  git(repo, ["worktree", "prune"]);
  return true;
}

export const stageAll = (worktree: string): void => void git(worktree, ["add", "-A"]);

export const stagedNames = (worktree: string): string[] =>
  // --no-renames: a moved file must list its old path too, or a move would hide a protected file.
  git(worktree, ["diff", "--cached", "--no-renames", "--name-only", "-z"])
    .split("\0")
    .filter((n) => n !== "");

// Lines added and deleted in the staged change; binary files count as 0.
export function stagedNumstat(worktree: string): { added: number; deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const line of git(worktree, ["diff", "--cached", "--numstat"]).split(/\r?\n/)) {
    const [a, d] = line.split("\t");
    if (a && /^\d+$/.test(a)) added += Number(a);
    if (d && /^\d+$/.test(d)) deleted += Number(d);
  }
  return { added, deleted };
}

// Commits what is staged as bench-loop, without touching any git config or running hooks.
export function commitStaged(worktree: string, message: string): string {
  git(worktree, [
    "-c",
    "user.name=bench-loop",
    "-c",
    "user.email=bench-loop@localhost",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--no-verify",
    "-q",
    "-m",
    message,
  ]);
  return revParse(worktree);
}
