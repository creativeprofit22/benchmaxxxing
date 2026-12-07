import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyCleanup,
  planCleanup,
  readMarker,
  runsDir,
  scanRuns,
  withRun,
  writeMarker,
  type RunInfo,
} from "./retention.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "bmx-retention-"));
  temps.push(dir);
  return dir;
}
function makeRun(root: string, id: string, bytes = 10, marker?: "passed" | "failed", at = 0) {
  const dir = join(runsDir(root), id);
  mkdirSync(join(dir, "0"), { recursive: true });
  writeFileSync(join(dir, "0", "stdout.txt"), "x".repeat(bytes));
  if (marker) writeMarker(dir, { status: marker, finishedAt: at });
  return dir;
}

const run = (id: string, status: RunInfo["status"], finishedAt: number, bytes = 1): RunInfo => ({
  id,
  status,
  finishedAt,
  bytes,
});
const ids = (list: { id: string }[]) => list.map((r) => r.id).sort();

test("passing runs are deleted with a reason", () => {
  const plan = planCleanup([run("p", "passed", 1), run("f", "failed", 2)]);
  expect(plan.delete).toEqual([{ id: "p", reason: "passed; summary saved" }]);
  expect(ids(plan.keep)).toEqual(["f"]);
});

test("keeps the newest 5 failures by default, unknown counts as failed", () => {
  const runs = [1, 2, 3, 4, 5, 6, 7].map((n) => run(`r${n}`, n % 2 ? "failed" : "unknown", n));
  const plan = planCleanup(runs);
  expect(ids(plan.keep)).toEqual(["r3", "r4", "r5", "r6", "r7"]);
  expect(plan.delete).toEqual([
    { id: "r2", reason: "older than the last 5 failures" },
    { id: "r1", reason: "older than the last 5 failures" },
  ]);
});

test("over the size cap the oldest kept runs go first", () => {
  const runs = [run("a", "failed", 1, 50), run("b", "failed", 2, 50), run("c", "failed", 3, 50)];
  const plan = planCleanup(runs, { maxBytes: 100 });
  expect(plan.delete).toEqual([{ id: "a", reason: "over size cap" }]);
  expect(plan.totalBytesAfter).toBe(100);
});

test("the protected run survives the size cap and keepFailed", () => {
  const runs = [run("old", "failed", 1, 10), run("now", "failed", 0, 500)];
  const plan = planCleanup(runs, { maxBytes: 100, keepFailed: 0, protect: "now" });
  expect(ids(plan.keep)).toEqual(["now"]);
  expect(ids(plan.delete)).toEqual(["old"]);
});

test("planCleanup validates options and leaves its input alone", () => {
  expect(() => planCleanup([], { keepFailed: -1 })).toThrow(RangeError);
  expect(() => planCleanup([], { keepFailed: 1.5 })).toThrow(RangeError);
  expect(() => planCleanup([], { maxBytes: -1 })).toThrow(RangeError);
  expect(() => planCleanup([], { maxBytes: Number.NaN })).toThrow(RangeError);
  const runs = [run("b", "failed", 1), run("a", "failed", 2)];
  const copy = structuredClone(runs);
  planCleanup(runs, { keepFailed: 0 });
  expect(runs).toEqual(copy);
});

test("applyCleanup deletes a folder inside .gg/runs; missing ones are a no-op", () => {
  const root = tempRoot();
  const dir = makeRun(root, "r1");
  const out = applyCleanup(
    {
      delete: [
        { id: "r1", reason: "" },
        { id: "gone", reason: "" },
      ],
    },
    root,
  );
  expect(out).toEqual({ deleted: ["r1"], refused: [] });
  expect(existsSync(dir)).toBe(false);
});

test("applyCleanup refuses paths that escape .gg/runs", () => {
  const root = tempRoot();
  makeRun(root, "r1");
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "precious");
  const escapes = ["../../outside", "..", "../", "r1/../../../outside", outside, "."];
  const out = applyCleanup({ delete: escapes.map((id) => ({ id, reason: "" })) }, root);
  expect(out.deleted).toEqual([]);
  expect(out.refused.map((r) => r.id)).toEqual(escapes);
  expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  expect(existsSync(join(runsDir(root), "r1"))).toBe(true);
});

test("applyCleanup refuses a junction that points outside .gg/runs", () => {
  const root = tempRoot();
  mkdirSync(runsDir(root), { recursive: true });
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "precious");
  symlinkSync(outside, join(runsDir(root), "link"), "junction");
  const out = applyCleanup({ delete: [{ id: "link", reason: "" }] }, root);
  expect(out).toEqual({
    deleted: [],
    refused: [{ id: "link", reason: "path resolves outside .gg/runs" }],
  });
  expect(existsSync(join(outside, "keep.txt"))).toBe(true);
});

test("scanRuns reads markers and sizes, unknown when the marker is missing or bad", () => {
  const root = tempRoot();
  expect(scanRuns(root)).toEqual([]);
  makeRun(root, "p", 10, "passed", 111);
  makeRun(root, "f", 20, "failed", 222);
  makeRun(root, "none", 5);
  const bad = makeRun(root, "bad", 5);
  writeFileSync(join(bad, "run.json"), "{not json");
  const byId = Object.fromEntries(scanRuns(root).map((r) => [r.id, r]));
  expect(byId.p?.status).toBe("passed");
  expect(byId.p?.finishedAt).toBe(111);
  expect(byId.f?.status).toBe("failed");
  expect(byId.f?.bytes).toBeGreaterThan(20);
  expect(byId.none?.status).toBe("unknown");
  expect(byId.bad?.status).toBe("unknown");
  expect(readMarker(bad)).toBeUndefined();
});

test("withRun deletes a passing run only after its summary is saved", async () => {
  const root = tempRoot();
  makeRun(root, "oldpass", 1, "passed", 1);
  const events: string[] = [];
  const out = await withRun(
    {
      root,
      runId: "now",
      saveSummary: async (s: string) => {
        events.push(`save:${s}`);
        events.push(`exists:${existsSync(join(runsDir(root), "now"))}`);
      },
    },
    async () => {
      makeRun(root, "now");
      return { status: "passed", summary: "ok" };
    },
  );
  expect(events).toEqual(["save:ok", "exists:true"]);
  expect(out.status).toBe("passed");
  expect(out.cleanup.deleted.sort()).toEqual(["now", "oldpass"]);
  expect(existsSync(join(runsDir(root), "now"))).toBe(false);
});

test("withRun keeps the folder as failed when saving the summary throws", async () => {
  const root = tempRoot();
  const promise = withRun(
    {
      root,
      runId: "now",
      saveSummary: () => {
        throw new Error("disk full");
      },
    },
    async () => ({ status: "passed", summary: 1 }),
  );
  await expect(promise).rejects.toThrow("disk full");
  expect(readMarker(join(runsDir(root), "now"))?.status).toBe("failed");
});

test("withRun keeps a crashed run, rethrows, and still cleans older runs", async () => {
  const root = tempRoot();
  makeRun(root, "oldpass", 1, "passed", 1);
  const promise = withRun({ root, runId: "now", saveSummary: () => {} }, async () => {
    makeRun(root, "now");
    throw new Error("boom");
  });
  await expect(promise).rejects.toThrow("boom");
  expect(readMarker(join(runsDir(root), "now"))?.status).toBe("failed");
  expect(existsSync(join(runsDir(root), "oldpass"))).toBe(false);
});

test("withRun keeps the current failure even over the cap", async () => {
  const root = tempRoot();
  makeRun(root, "older", 50, "failed", 1);
  const out = await withRun(
    { root, runId: "now", maxBytes: 0, saveSummary: () => {}, now: () => 2 },
    async () => {
      makeRun(root, "now", 50);
      return { status: "failed", summary: null };
    },
  );
  expect(out.cleanup.deleted).toEqual(["older"]);
  expect(existsSync(join(runsDir(root), "now"))).toBe(true);
});

test("withRun rejects a runId that isn't a single folder name", async () => {
  const body = async () => ({ status: "passed" as const, summary: 0 });
  for (const runId of ["..", "a/b", "..\\x", ""]) {
    await expect(withRun({ root: tempRoot(), runId, saveSummary: () => {} }, body)).rejects.toThrow(
      RangeError,
    );
  }
});
