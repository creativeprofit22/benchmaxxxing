import { describe, expect, test } from "bun:test";
import { fakeConnector, fakeLoadSampler, fakeProcessRunner } from "./fakes.ts";

const cand = { id: "c1", connector: "fake", options: {} };
const task = { id: "t1", prompt: "hi" };

describe("fakeProcessRunner", () => {
  test("returns scripted results in order and records calls", async () => {
    const r = fakeProcessRunner([
      { code: 0, stdout: "a", stderr: "" },
      { code: 1, stdout: "", stderr: "b" },
    ]);
    expect(await r.run(["x"])).toEqual({ code: 0, stdout: "a", stderr: "" });
    expect((await r.run(["y"], { cwd: "d" })).code).toBe(1);
    expect(r.calls).toEqual([{ cmd: ["x"] }, { cmd: ["y"], opts: { cwd: "d" } }]);
  });
  test("throws once the script runs out", async () => {
    const r = fakeProcessRunner([]);
    await expect(r.run(["x"])).rejects.toThrow("script has 0 result(s)");
  });
  test("accepts a function of the command", async () => {
    const r = fakeProcessRunner((cmd) => ({ code: 0, stdout: cmd.join(","), stderr: "" }));
    expect((await r.run(["a", "b"])).stdout).toBe("a,b");
  });
});

describe("fakeLoadSampler", () => {
  test("loops over a script", async () => {
    const s = fakeLoadSampler({ script: [10, 90] });
    expect([await s.sample(), await s.sample(), await s.sample()]).toEqual([10, 90, 10]);
  });
  test("same seed gives the same values, all within 0-100", async () => {
    const a = fakeLoadSampler({ seed: 7 });
    const b = fakeLoadSampler({ seed: 7 });
    const c = fakeLoadSampler({ seed: 8 });
    const va: number[] = [];
    const vb: number[] = [];
    const vc: number[] = [];
    for (let i = 0; i < 20; i++) {
      va.push(await a.sample());
      vb.push(await b.sample());
      vc.push(await c.sample());
    }
    expect(va).toEqual(vb);
    expect(va).not.toEqual(vc);
    for (const v of va) expect(v >= 0 && v <= 100).toBe(true);
  });
});

describe("fakeConnector", () => {
  test("returns scripted pass, tokens and files", async () => {
    const c = fakeConnector({ name: "f", script: [{ pass: true, tokens: 5, files: ["a"] }] });
    expect(await c.runTask(cand, task)).toEqual({
      candidateId: "c1",
      taskId: "t1",
      pass: true,
      tokens: 5,
      files: ["a"],
    });
    expect(c.calls).toHaveLength(1);
    await expect(c.runTask(cand, task)).rejects.toThrow("past the end");
  });
  test("same seed gives the same results", async () => {
    const a = fakeConnector({ name: "f", seed: 3 });
    const b = fakeConnector({ name: "f", seed: 3 });
    for (let i = 0; i < 5; i++)
      expect(await a.runTask(cand, task)).toEqual(await b.runTask(cand, task));
  });
});
