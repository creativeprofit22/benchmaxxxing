import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { runSlot } from "./command.ts";
import { scanRuns } from "./retention.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bmx-command-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const node = (code: string) => [process.execPath, "-e", code];

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("records exit code and output files under <root>/.gg/runs/<runId>/<slot>/", async () => {
  const r = await runSlot({
    cmd: node(
      `process.stdout.write("hello out"); process.stderr.write("hello err"); process.exit(3)`,
    ),
    timeoutMs: 60_000,
    runId: "run-a",
    slot: 7,
    root,
  });
  expect(r.exitCode).toBe(3);
  expect(r.timedOut).toBe(false);
  expect(r.signal).toBeNull();
  expect(relative(root, r.stdoutPath).replaceAll("\\", "/")).toBe(".gg/runs/run-a/7/stdout.txt");
  expect(relative(root, r.stderrPath).replaceAll("\\", "/")).toBe(".gg/runs/run-a/7/stderr.txt");
  expect(readFileSync(r.stdoutPath, "utf8")).toBe("hello out");
  expect(readFileSync(r.stderrPath, "utf8")).toBe("hello err");
});

test("passes env and cwd to the child", async () => {
  const r = await runSlot({
    cmd: node(`process.stdout.write(process.env.BMX_TEST + "|" + process.cwd())`),
    cwd: root,
    env: { BMX_TEST: "yes" },
    timeoutMs: 60_000,
    runId: "run-b",
    slot: 0,
    root,
  });
  expect(r.exitCode).toBe(0);
  const [env, cwd] = readFileSync(r.stdoutPath, "utf8").split("|");
  expect(env).toBe("yes");
  expect(cwd?.toLowerCase()).toBe(root.toLowerCase());
});

test("a missing executable gives exitCode null without throwing", async () => {
  const r = await runSlot({
    cmd: ["bmx-definitely-not-a-real-program-xyz"],
    timeoutMs: 60_000,
    runId: "run-c",
    slot: 0,
    root,
  });
  expect(r.exitCode).toBeNull();
  expect(r.timedOut).toBe(false);
  expect(readFileSync(r.stderrPath, "utf8").length).toBeGreaterThan(0);
});

test("a hanging child is recorded as a timeout, not a failure", async () => {
  const r = await runSlot({
    cmd: node(`setInterval(() => {}, 1000)`),
    timeoutMs: 500,
    runId: "run-d",
    slot: 0,
    root,
  });
  expect(r.timedOut).toBe(true);
  expect(r.exitCode).toBeNull();
});

test("on timeout the grandchild is killed too", async () => {
  const pidFile = join(root, "grandchild.pid");
  const grandchild = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
  const child = `require("node:child_process").spawn(${JSON.stringify(process.execPath)}, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" }); setInterval(() => {}, 1000)`;
  const r = await runSlot({
    cmd: node(child),
    timeoutMs: 15_000,
    runId: "run-e",
    slot: 0,
    root,
  });
  expect(r.timedOut).toBe(true);
  expect(existsSync(pidFile)).toBe(true);
  const pid = Number(readFileSync(pidFile, "utf8"));
  expect(pid).toBeGreaterThan(0);
  // The suite timeout is the hang alarm if the grandchild survives.
  while (alive(pid)) await Bun.sleep(100);
  expect(alive(pid)).toBe(false);
});

test.skipIf(process.platform === "win32")(
  "a child killed by a signal we didn't send records the signal",
  async () => {
    const r = await runSlot({
      cmd: node(`process.kill(process.pid, "SIGTERM")`),
      timeoutMs: 60_000,
      runId: "run-sig",
      slot: 0,
      root,
    });
    expect(r.signal).toBe("SIGTERM");
    expect(r.exitCode).toBeNull();
    expect(r.timedOut).toBe(false);
    expect(readFileSync(r.stderrPath, "utf8")).toContain("killed by signal SIGTERM");
  },
);

test("slot output lands where clean-up scans: <root>/.gg/runs/<runId>/<slot>/", async () => {
  const r = await runSlot({
    cmd: node(`process.stdout.write("x")`),
    timeoutMs: 60_000,
    runId: "run-shared",
    slot: 2,
    root,
  });
  expect(existsSync(join(root, ".gg", "runs", "run-shared", "2", "stdout.txt"))).toBe(true);
  expect(r.stdoutPath).toBe(join(root, ".gg", "runs", "run-shared", "2", "stdout.txt"));
  expect(scanRuns(root).map((run) => run.id)).toEqual(["run-shared"]);
});

test("records peak memory and CPU time of a child holding a 200 MB buffer", async () => {
  const MB = 1024 * 1024;
  const r = await runSlot({
    cmd: node(
      `const b = Buffer.alloc(200 * ${MB}, 1); const t = Date.now(); while (Date.now() - t < 300) {}`,
    ),
    timeoutMs: 60_000,
    runId: "run-mem",
    slot: 0,
    root,
    sampleIntervalMs: 20,
  });
  expect(r.exitCode).toBe(0);
  expect(r.peakMemoryBytes).toBeGreaterThan(150 * MB);
  if (process.platform !== "darwin") {
    expect(r.cpuMs).toBeGreaterThan(0);
    expect(r.cpuScope).toBe(process.platform === "win32" ? "tree" : "child");
  }
});

test("reported: BENCH lines on stdout become SlotResult.reported, only when asked", async () => {
  const code = `console.log("BENCH actionMs=12.5"); console.log("other"); console.log("BENCH actionMs=9")`;
  const asked = await runSlot({
    cmd: node(code),
    timeoutMs: 60_000,
    runId: "run-r",
    slot: 0,
    root,
    reported: true,
  });
  expect(asked.reported).toEqual({ actionMs: 9 });
  const plain = await runSlot({
    cmd: node(code),
    timeoutMs: 60_000,
    runId: "run-r",
    slot: 1,
    root,
  });
  expect(plain.reported).toBeUndefined();
});
