import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunInput } from "./agent.ts";
import { createFakeAgent, fakeAgent, readDirectives } from "./fake-agent.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const input = (prompt: string, over: Partial<AgentRunInput> = {}): AgentRunInput => {
  const d = mkdtempSync(join(tmpdir(), "bench-fake-agent-"));
  dirs.push(d);
  mkdirSync(join(d, "work"));
  writeFileSync(join(d, "work", "old.txt"), "old");
  return {
    prompt,
    workdir: join(d, "work"),
    model: "fake",
    timeoutMs: 1000,
    slot: "0/agent",
    outDir: join(d, "agent"),
    seed: 7,
    ...over,
  };
};
const noRunSlot = { runSlot: () => Promise.reject(new Error("the fake starts no processes")) };

test("follows @fake lines from the prompt: writes, deletes and records a transcript", async () => {
  const inp = input(
    'Fix it.\n@fake {"write": {"a/b.txt": "hi"}, "delete": ["old.txt"], "tokens": 500}',
  );
  const r = await fakeAgent.run(inp, noRunSlot);
  expect(readFileSync(join(inp.workdir, "a", "b.txt"), "utf8")).toBe("hi");
  expect(existsSync(join(inp.workdir, "old.txt"))).toBe(false);
  expect(r).toEqual({
    started: true,
    exitCode: 0,
    timedOut: false,
    tokens: 500,
    costUsd: 0.0015,
    transcriptPath: join(inp.outDir, "transcript.txt"),
  });
  expect(readFileSync(r.transcriptPath, "utf8")).toContain("wrote a/b.txt");
});

test("reads directives from AGENTS.md in the work folder too; the prompt wins", async () => {
  const inp = input('@fake {"exit": 3}');
  writeFileSync(join(inp.workdir, "AGENTS.md"), '@fake {"exit": 2, "tokens": 9}');
  const r = await fakeAgent.run(inp, noRunSlot);
  expect(r.exitCode).toBe(3);
  expect(r.tokens).toBe(9);
});

test("the same seed gives the same result; solveRate is seeded", async () => {
  const prompt = '@fake {"solveRate": 0.5, "write": {"x.txt": "1"}}';
  const outcomes = async (seed: number) => {
    const inp = input(prompt, { seed });
    const r = await fakeAgent.run(inp, noRunSlot);
    return [existsSync(join(inp.workdir, "x.txt")), r.tokens];
  };
  const first = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(outcomes));
  const again = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(outcomes));
  expect(again).toEqual(first);
  const solved = first.filter(([s]) => s).length;
  expect(solved).toBeGreaterThan(0);
  expect(solved).toBeLessThan(8);
});

test("timeouts and cannot-start are scriptable", async () => {
  const t = await fakeAgent.run(
    input('@fake {"timeout": true, "write": {"x.txt": "1"}}'),
    noRunSlot,
  );
  expect(t.timedOut).toBe(true);
  expect(t.exitCode).toBeNull();
  const c = await createFakeAgent(() => ({ cannotStart: true })).run(input(""), noRunSlot);
  expect(c.started).toBe(false);
  expect(c.tokens).toBeNull();
});

test("refuses paths outside the work folder and models other than fake", async () => {
  await expect(
    fakeAgent.run(input('@fake {"write": {"../x.txt": "1"}}'), noRunSlot),
  ).rejects.toThrow('the fake agent may only touch files inside its work folder, got "../x.txt"');
  await expect(fakeAgent.run(input("", { model: "sonnet" }), noRunSlot)).rejects.toThrow(
    'the fake agent only runs model "fake", got "sonnet"',
  );
});

test("lines that only look like directives are ignored", () => {
  expect(readDirectives("@fake {not json}\n@fake [1]\nsay @fake {}")).toEqual({});
});
