// Connector "fake": a deterministic agent for tests and free sample runs. No network, no processes.
// It follows "@fake {json}" lines in its prompt and in the work folder's AGENTS.md (later lines win):
// write (path → text), delete (paths), solveRate (0..1, chance the edits happen; seeded), exit,
// tokens, costUsd, timeout, cannotStart. It writes real files, so the check and changed files are real.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { makeRng, seedFrom } from "../core/rng.ts";
import type { AgentConnector, AgentRunInput } from "./agent.ts";

export type FakeAction = {
  write?: Record<string, string>;
  delete?: string[];
  solveRate?: number;
  exit?: number;
  tokens?: number;
  costUsd?: number;
  timeout?: boolean;
  cannotStart?: boolean;
};

const DIRECTIVE = /^\s*@fake\s+(\{.*\})\s*$/;

export function readDirectives(text: string): FakeAction {
  let action: FakeAction = {};
  for (const line of text.split(/\r?\n/)) {
    const m = DIRECTIVE.exec(line);
    if (!m) continue;
    try {
      const parsed = JSON.parse(m[1]!) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        action = { ...action, ...(parsed as FakeAction) };
      }
    } catch {
      // Not a directive after all; the fake ignores it like any other text.
    }
  }
  return action;
}

function fromWorkdir(input: AgentRunInput): FakeAction {
  const agentsMd = join(input.workdir, "AGENTS.md");
  const fileText = existsSync(agentsMd) ? readFileSync(agentsMd, "utf8") : "";
  return readDirectives(`${fileText}\n${input.prompt}`);
}

export function createFakeAgent(
  script: (input: AgentRunInput) => FakeAction = fromWorkdir,
): AgentConnector {
  return {
    name: "fake",
    models: ["fake"],
    async run(input) {
      if (input.model !== "fake") {
        throw new Error(`the fake agent only runs model "fake", got "${input.model}"`);
      }
      const action = script(input);
      const transcriptPath = join(input.outDir, "transcript.txt");
      mkdirSync(input.outDir, { recursive: true });
      const log = [`fake agent, seed ${input.seed}`, `prompt: ${input.prompt}`];
      if (action.cannotStart) {
        writeFileSync(transcriptPath, `${[...log, "could not start (scripted)"].join("\n")}\n`);
        return {
          started: false,
          exitCode: null,
          timedOut: false,
          tokens: null,
          costUsd: null,
          transcriptPath,
          note: "the fake agent was scripted not to start",
        };
      }
      const rng = makeRng(seedFrom(`${input.seed}:fake-agent`));
      const solves = rng() < (action.solveRate ?? 1);
      const inside = (path: string) => {
        const full = resolve(input.workdir, path);
        if (!full.startsWith(resolve(input.workdir) + sep)) {
          throw new Error(
            `the fake agent may only touch files inside its work folder, got "${path}"`,
          );
        }
        return full;
      };
      if (solves && !action.timeout) {
        for (const [path, text] of Object.entries(action.write ?? {})) {
          const full = inside(path);
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, text);
          log.push(`wrote ${path}`);
        }
        for (const path of action.delete ?? []) {
          rmSync(inside(path), { force: true });
          log.push(`deleted ${path}`);
        }
      } else {
        log.push(action.timeout ? "timed out (scripted)" : "made no changes this time");
      }
      const tokens = action.tokens ?? 1000 + Math.floor(rng() * 1000);
      // Pretend price of $3 per million tokens, so sample runs show a cost.
      const costUsd = action.costUsd ?? (tokens * 3) / 1e6;
      writeFileSync(transcriptPath, `${[...log, `tokens: ${tokens}`].join("\n")}\n`);
      return {
        started: true,
        exitCode: action.timeout ? null : (action.exit ?? 0),
        timedOut: action.timeout ?? false,
        tokens,
        costUsd,
        transcriptPath,
      };
    },
  };
}

export const fakeAgent = createFakeAgent();
