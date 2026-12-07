// Connector "command": runs candidate.options.command with the task prompt on stdin; exit 0 passes.
// It can't see tokens used or files written, so it reports both as null (unknown).
import type { Connector, ProcessRunner } from "../contract/types.ts";

export function commandConnector(runner: ProcessRunner): Connector {
  return {
    name: "command",
    async runTask(candidate, task) {
      const cmd = candidate.options.command;
      if (!Array.isArray(cmd) || cmd.length === 0 || !cmd.every((p) => typeof p === "string")) {
        throw new Error(
          `Candidate "${candidate.id}": options.command must be a non-empty list of strings`,
        );
      }
      const r = await runner.run(cmd, { stdin: task.prompt });
      return {
        candidateId: candidate.id,
        taskId: task.id,
        pass: r.code === 0,
        tokens: null,
        files: null,
      };
    },
  };
}
