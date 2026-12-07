// Connector "ggcoder": the only file that knows GG Coder. Runs its headless --json mode in the
// work folder with the app's own Node, then reads token use from the NDJSON transcript.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentConnector, AgentRunResult, ModelTier } from "./agent.ts";

export const GGCODER_MODELS: Record<Exclude<ModelTier, "fake">, string> = {
  sonnet: "claude-sonnet-5-5",
  opus: "claude-opus-5-5",
};

// List prices in dollars per million tokens; GG Coder reports none, so cost is an estimate.
export const GGCODER_PRICES: Record<string, { input: number; output: number }> = {
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-opus-5-5": { input: 4, output: 20 },
};
const CACHE_READ_FACTOR = 0.1;
const CACHE_WRITE_FACTOR = 1.25;

// Desktop installs, newest first; each ships ggnode.exe and sidecar/app-sidecar.mjs.
export const GGCODER_APP_FOLDERS = ["GG Coder Local Fork", "GG Coder"];
// Installs that keep their login under ~/.gg/identities/<id>, which headless mode only finds via GG_AGENT_DIR.
const GGCODER_IDENTITIES: Record<string, string> = {
  "GG Coder Local Fork": "com.ggcoder.local-fork",
};

export type GgcoderLaunch = { cmd: string[]; env?: Record<string, string> };

export type LauncherDeps = {
  env?: Record<string, string | undefined>;
  platform?: string;
  exists?: (path: string) => boolean;
  which?: (name: string) => string | null;
  home?: string;
};

// The command that starts GG Coder, without its arguments; null when it is not installed.
export function findGgcoder(deps: LauncherDeps = {}): GgcoderLaunch | null {
  const env = deps.env ?? process.env;
  const exists = deps.exists ?? existsSync;
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    const local = env.LOCALAPPDATA;
    if (local) {
      for (const folder of GGCODER_APP_FOLDERS) {
        const node = join(local, folder, "ggnode.exe");
        const entry = join(local, folder, "sidecar", "app-sidecar.mjs");
        if (!exists(node) || !exists(entry)) continue;
        const identity = GGCODER_IDENTITIES[folder];
        const agentDir = identity
          ? join(deps.home ?? homedir(), ".gg", "identities", identity)
          : null;
        if (agentDir && !env.GG_AGENT_DIR && exists(agentDir)) {
          return { cmd: [node, entry], env: { GG_AGENT_DIR: agentDir } };
        }
        return { cmd: [node, entry] };
      }
    }
    // An npm .cmd shim can't be spawned without a shell, so only the app install counts on Windows.
    return null;
  }
  const found = (deps.which ?? ((name: string) => Bun.which(name)))("ggcoder");
  return found ? { cmd: [found] } : null;
}

export function ggcoderArgs(model: string, prompt: string, maxTurns?: number): string[] {
  const args = ["--json", "--model", model];
  if (maxTurns !== undefined) args.push("--max-turns", String(maxTurns));
  // Its options are strict, so a prompt starting with "-" must come after "--".
  args.push("--", prompt);
  return args;
}

export type Usage = { tokens: number; costUsd: number | null };

const count = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;

// Token total and estimated cost from the last agent_done event; null when there is none.
export function parseTranscript(text: string, model: string): Usage | null {
  let usage: Usage | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    let event: { type?: unknown; totalUsage?: Record<string, unknown> };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type !== "agent_done" || typeof event.totalUsage !== "object") continue;
    const u = event.totalUsage ?? {};
    const input = count(u.inputTokens);
    const output = count(u.outputTokens);
    if (input === null || output === null) continue;
    const cacheRead = count(u.cacheRead) ?? 0;
    const cacheWrite = count(u.cacheWrite) ?? 0;
    const price = GGCODER_PRICES[model];
    usage = {
      tokens: input + output + cacheRead + cacheWrite,
      costUsd: price
        ? (input * price.input +
            output * price.output +
            cacheRead * price.input * CACHE_READ_FACTOR +
            cacheWrite * price.input * CACHE_WRITE_FACTOR) /
          1e6
        : null,
    };
  }
  return usage;
}

export function ggcoderConnector(launcher: LauncherDeps = {}): AgentConnector {
  return {
    name: "ggcoder",
    models: ["sonnet", "opus"],
    async run(input, deps): Promise<AgentRunResult> {
      if (input.model === "fake") {
        throw new Error('the ggcoder connector runs "sonnet" or "opus", not "fake"');
      }
      const model = GGCODER_MODELS[input.model];
      const launch = findGgcoder(launcher);
      if (launch === null) {
        mkdirSync(input.outDir, { recursive: true });
        const transcriptPath = join(input.outDir, "transcript.txt");
        const note = `GG Coder was not found (looked for ${GGCODER_APP_FOLDERS.join(" and ")} under %LOCALAPPDATA%, or ggcoder on PATH)`;
        writeFileSync(transcriptPath, `${note}\n`);
        return {
          started: false,
          exitCode: null,
          timedOut: false,
          tokens: null,
          costUsd: null,
          transcriptPath,
          note,
        };
      }
      const r = await deps.runSlot({
        cmd: [...launch.cmd, ...ggcoderArgs(model, input.prompt, input.maxTurns)],
        cwd: input.workdir,
        ...(launch.env ? { env: launch.env } : {}),
        timeoutMs: input.timeoutMs,
        slot: input.slot,
      });
      // No exit code, no timeout and no signal: the process never started.
      const started = !(r.exitCode === null && !r.timedOut && r.signal === null);
      const text = existsSync(r.stdoutPath) ? readFileSync(r.stdoutPath, "utf8") : "";
      const usage = parseTranscript(text, model);
      const result: AgentRunResult = {
        started,
        exitCode: r.exitCode,
        timedOut: r.timedOut,
        tokens: usage?.tokens ?? null,
        costUsd: usage?.costUsd ?? null,
        transcriptPath: r.stdoutPath,
      };
      if (!started) {
        const err = existsSync(r.stderrPath) ? readFileSync(r.stderrPath, "utf8").trim() : "";
        result.note = `GG Coder could not start${err ? `: ${err.split(/\r?\n/)[0]}` : ""}`;
      }
      return result;
    },
  };
}
