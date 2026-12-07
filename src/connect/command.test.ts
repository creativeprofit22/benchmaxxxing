import { expect, test } from "bun:test";
import { fakeProcessRunner } from "../contract/fakes.ts";
import { commandConnector } from "./command.ts";

const task = { id: "t1", prompt: "solve it" };

test("runs the command with the prompt on stdin; exit 0 passes", async () => {
  const runner = fakeProcessRunner([
    { code: 0, stdout: "", stderr: "" },
    { code: 2, stdout: "", stderr: "" },
  ]);
  const c = commandConnector(runner);
  const cand = { id: "c1", connector: "command", options: { command: ["tool", "-x"] } };
  expect(await c.runTask(cand, task)).toEqual({
    candidateId: "c1",
    taskId: "t1",
    pass: true,
    tokens: null,
    files: null,
  });
  expect((await c.runTask(cand, task)).pass).toBe(false);
  expect(runner.calls[0]).toEqual({ cmd: ["tool", "-x"], opts: { stdin: "solve it" } });
});

test("a missing or malformed command is a plain error", async () => {
  const c = commandConnector(fakeProcessRunner([]));
  for (const command of [undefined, "tool", [], [1]]) {
    await expect(
      c.runTask({ id: "c1", connector: "command", options: { command } }, task),
    ).rejects.toThrow('Candidate "c1": options.command must be a non-empty list of strings');
  }
});
