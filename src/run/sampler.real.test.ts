import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { samplePeakMemory } from "./sampler.ts";

const MB = 1024 * 1024;
// Fills the buffer so the pages are really in memory, then holds it briefly.
const ALLOC = `const b = Buffer.alloc(200 * ${MB}, 1); const t = Date.now(); while (Date.now() - t < 300) {}`;

function sample(code: string) {
  const child = spawn(process.execPath, ["-e", code], { stdio: "ignore", windowsHide: true });
  const sampler = samplePeakMemory(child.pid!);
  return new Promise<Awaited<ReturnType<typeof sampler.stop>>>((resolve) =>
    child.once("exit", () => resolve(sampler.stop())),
  );
}

test("a child holding a 200 MB buffer peaks above 150 MB", async () => {
  const r = await sample(ALLOC);
  expect(r.peakBytes).toBeGreaterThan(150 * MB);
});

test.if(process.platform === "win32")("a grandchild's memory counts toward the tree", async () => {
  const r = await sample(
    `require("node:child_process").spawnSync(process.execPath, ["-e", ${JSON.stringify(ALLOC)}])`,
  );
  expect(r.peakBytes).toBeGreaterThan(150 * MB);
  expect(r.cpuScope).toBe("tree");
});

test.if(process.platform !== "darwin")("a busy child reports CPU time", async () => {
  const r = await sample(`let x = 0; for (let i = 0; i < 3e8; i++) x += i; console.log(x)`);
  expect(r.cpuMs).toBeGreaterThan(0);
});
