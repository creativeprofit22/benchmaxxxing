// `bench run <config.json> [--seed N]`: checks the config, runs the comparison, prints the verdict.
// `bench plan <config.json> [--runs N] [--seed N]`: a short pilot that suggests maxRuns.
// `bench fresh [path]`: reports what is behind its latest release; exit 0 after any report.
// `bench criteria [profile.json]`: one card per criterion; exit 0 after the cards, 2 on a bad profile.
// `bench detect [path]`: writes <path>/.gg/bench/criteria.draft.json; exit 1 when it refuses to overwrite.
// `bench loop <loop.json>`: asks once, then keeps or undoes agent attempts; exit 1 when not approved or stopped.
// Agent configs ("kind": "agent") run a fixed tally instead; plan refuses them.
// Exit codes: 0 verdict, tally or advice, 1 none (too noisy, a candidate failed, or plan could measure no spread), 2 usage or config error.
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentConnector } from "../connect/agent.ts";
import { agentConnectors } from "../connect/connectors.ts";
import type { Fetch } from "../connect/fresh.ts";
import type { Registry } from "../contract/registry.ts";
import { parseArgs } from "node:util";
import type { RunSlotOptions, SlotResult } from "../run/command.ts";
import { learnDir, learnedStore } from "../run/learned.ts";
import type { LoadSource } from "../run/load.ts";
import { compareAll, type CompareAllResult } from "./compare.ts";
import { driveAgentRun } from "./agent-run.ts";
import { benchConfigHash, configHash, loadBenchConfig, type Config } from "./config.ts";
import { executeCriteria } from "./criteria.ts";
import { executeDetect } from "./detect.ts";
import { count, explainAll, explainParts, headline, VERDICT_CATEGORIES } from "./explain.ts";
import { executeFresh } from "./fresh.ts";
import { executeLoop } from "./loop.ts";
import { loadLoopConfig } from "./loop-config.ts";
import { executePlan, PILOT_RUNS, pilotSize } from "./plan.ts";
import { executeRun, type CommandRunRecord, type RunReport } from "./run.ts";
import { gitCodeKey, openResume, type CodeKeyFn } from "./resume.ts";
import { renderRun } from "./table.ts";

export const USAGE = [
  "usage: bench run <config.json> [--seed N]",
  `       bench plan <config.json> [--runs N] [--seed N]   (pilot of ${PILOT_RUNS} runs per candidate by default)`,
  "       bench fresh [path]   (what is behind its latest release; path defaults to this folder)",
  "       bench criteria [profile.json]   (what to aim for and why; defaults to criteria.json, else the baseline)",
  "       bench detect [path]   (drafts .gg/bench/criteria.draft.json from the project's own files)",
  "       bench loop <loop.json>   (asks once, then lets an agent try changes and keeps only proven wins)",
].join("\n");

export type MainDeps = {
  cwd?: string;
  // Project folder that gets .gg/runs, .gg/history.jsonl and .gg/fresh-cache.json; defaults to cwd.
  root?: string;
  fetch?: Fetch;
  runId?: string;
  now?: () => number;
  commit?: (root: string) => string | null;
  slotRunner?: (opts: RunSlotOptions) => Promise<SlotResult>;
  load?: LoadSource;
  sleep?: (ms: number) => Promise<unknown>;
  out?: (text: string) => void;
  err?: (text: string) => void;
  // Agent configs: which connectors exist, and where temp work folders go (tests only).
  agentConnectors?: Registry<AgentConnector>;
  agentTempBase?: string;
  // bench loop's single question; defaults to one line from stdin.
  confirm?: (question: string) => Promise<string>;
  // Folder of the machine memory (learned.json); defaults to BENCH_LEARN_DIR, else ~/.gg/bench.
  learnDir?: string;
  // What code is being measured, for resuming a stopped bench run; null outside git.
  codeKey?: CodeKeyFn;
};

const andList = (xs: string[]) =>
  xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// The history line (plain sentences, as criteria cards read them) and the tables to print.
export function commandReport(config: Config, seed: number, r: CompareAllResult): RunReport {
  const { outcomes } = r;
  const first = outcomes[0]!;
  const ok = outcomes.every((o) => VERDICT_CATEGORIES.includes(o.category));
  const categories = new Set(outcomes.map((o) => o.category));
  const text = explainAll(outcomes);
  const anyFailed = Object.values(r.tally).some((items) =>
    Object.values(items).some((c) => c.failed > 0),
  );
  const record: CommandRunRecord = {
    configHash: configHash(config),
    seed,
    candidates: config.candidates,
    metric: config.metric,
    verdict: { category: categories.size === 1 ? first.category : "mixed", text },
    interval: first.interval,
    runs: first.runs,
  };
  if (outcomes.length > 1) {
    record.comparisons = outcomes.map((o) => ({
      rival: o.baseline,
      category: o.category,
      interval: o.interval,
      runs: o.runs,
    }));
  }
  if (config.onFailure === "count") record.tally = r.tally;
  if (Object.keys(r.versions).length > 0) record.versions = r.versions;

  const warnings = r.warnings;
  if (!ok) return { ok, record, display: [text, ...r.notes, ...warnings].join("\n") };
  const notes: string[] = [];
  for (const o of outcomes) {
    const own = explainParts(o).own.join(" ");
    if (own) notes.push(outcomes.length > 1 ? `vs ${o.baseline}: ${own}` : own);
  }
  const shared = explainParts(first).shared.join(" ");
  if (shared) notes.push(shared);
  const versions = Object.entries(r.versions);
  if (versions.length > 0) {
    notes.push(`Versions: ${versions.map(([name, v]) => `${name} ${v}`).join("; ")}.`);
  }
  notes.push(...r.notes, ...warnings);
  const display = renderRun({
    candidates: config.candidates.map((c) => c.name),
    items: config.items,
    metric: config.metric,
    direction: config.direction,
    outcomes,
    headline: outcomes.map(headline),
    tally: r.tally,
    showTally: config.onFailure === "count" || anyFailed,
    medians: r.medians,
    notes,
  });
  return { ok, record, display };
}

export async function main(argv: readonly string[], deps: MainDeps = {}): Promise<number> {
  const out = deps.out ?? ((text) => console.log(text));
  const err = deps.err ?? ((text) => console.error(text));
  const usage = (problem: string) => {
    err(`bench: ${problem}\n${USAGE}`);
    return 2;
  };

  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        seed: { type: "string" },
        runs: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    return usage(message(e));
  }
  if (parsed.values.help) {
    out(USAGE);
    return 0;
  }
  const [command, file, ...extra] = parsed.positionals;
  if (command === undefined) return usage("missing command");
  if (
    command !== "run" &&
    command !== "plan" &&
    command !== "fresh" &&
    command !== "criteria" &&
    command !== "detect" &&
    command !== "loop"
  ) {
    return usage(`unknown command "${command}"`);
  }
  if (command === "criteria") {
    if (extra.length > 0) return usage(`unexpected argument "${extra[0]}"`);
    if (parsed.values.seed !== undefined) return usage("--seed does not work with criteria");
    if (parsed.values.runs !== undefined) return usage("--runs does not work with criteria");
    const cwd = deps.cwd ?? process.cwd();
    if (file !== undefined && !existsSync(resolve(cwd, file))) {
      return usage(`${file}: no such file`);
    }
    const result = executeCriteria({ path: file, cwd, root: deps.root ?? cwd });
    if (!result.ok) {
      const n = result.errors.length;
      err(`bench: ${result.label} has ${n} problem${n === 1 ? "" : "s"}:`);
      for (const e of result.errors) err(`  - ${e}`);
      return 2;
    }
    out(result.text);
    return 0;
  }
  if (command === "detect") {
    if (extra.length > 0) return usage(`unexpected argument "${extra[0]}"`);
    if (parsed.values.seed !== undefined) return usage("--seed does not work with detect");
    if (parsed.values.runs !== undefined) return usage("--runs does not work with detect");
    const label = file ?? ".";
    const path = resolve(deps.cwd ?? process.cwd(), label);
    if (!existsSync(path)) return usage(`${label}: no such folder`);
    if (!statSync(path).isDirectory()) return usage(`${label}: not a folder`);
    try {
      const result = executeDetect({ path, label });
      if (!result.ok) {
        err(result.text);
        return 1;
      }
      out(result.text);
      return 0;
    } catch (e) {
      err(`bench: detect stopped with an error: ${message(e)}`);
      return 1;
    }
  }
  if (command === "loop") {
    if (file === undefined) return usage("missing <loop.json>");
    if (extra.length > 0) return usage(`unexpected argument "${extra[0]}"`);
    if (parsed.values.seed !== undefined)
      return usage("--seed does not work with loop; set seed in the loop config");
    if (parsed.values.runs !== undefined) return usage("--runs does not work with loop");
    const cwd = deps.cwd ?? process.cwd();
    const connectors = deps.agentConnectors ?? agentConnectors;
    const loaded = loadLoopConfig(resolve(cwd, file), { connectors });
    if (!loaded.ok) {
      const n = loaded.errors.length;
      err(`bench: ${file} has ${n} problem${n === 1 ? "" : "s"}:`);
      for (const e of loaded.errors) err(`  - ${e}`);
      return 2;
    }
    try {
      return await executeLoop(loaded.config, file, {
        connectors,
        confirm: deps.confirm,
        slotRunner: deps.slotRunner,
        load: deps.load,
        sleep: deps.sleep,
        learned: learnedStore(deps.learnDir ?? learnDir()),
        now: deps.now,
        loopId: deps.runId,
        out,
        err,
      });
    } catch (e) {
      err(`bench: the loop stopped with an error: ${message(e)}`);
      return 1;
    }
  }
  if (command === "fresh") {
    if (extra.length > 0) return usage(`unexpected argument "${extra[0]}"`);
    if (parsed.values.seed !== undefined) return usage("--seed does not work with fresh");
    if (parsed.values.runs !== undefined) return usage("--runs does not work with fresh");
    const cwd = deps.cwd ?? process.cwd();
    const path = resolve(cwd, file ?? ".");
    if (!existsSync(path)) return usage(`${file}: no such file or folder`);
    try {
      out(
        await executeFresh({
          path,
          label: file ?? ".",
          root: deps.root ?? cwd,
          fetch: deps.fetch,
          now: deps.now,
          bunVersion: process.versions.bun,
        }),
      );
      return 0;
    } catch (e) {
      err(`bench: fresh stopped with an error: ${message(e)}`);
      return 1;
    }
  }
  if (file === undefined) return usage("missing <config.json>");
  if (extra.length > 0) return usage(`unexpected argument "${extra[0]}"`);
  const seedText = parsed.values.seed;
  if (seedText !== undefined && !(/^-?\d+$/.test(seedText) && Number.isSafeInteger(+seedText))) {
    return usage(`--seed: expected a whole number, got "${seedText}"`);
  }
  const runsText = parsed.values.runs;
  if (runsText !== undefined && command !== "plan") return usage("--runs only works with plan");
  if (
    runsText !== undefined &&
    !(/^\d+$/.test(runsText) && +runsText >= 2 && Number.isSafeInteger(+runsText))
  ) {
    return usage(`--runs: expected a whole number of at least 2, got "${runsText}"`);
  }

  const cwd = deps.cwd ?? process.cwd();
  const connectors = deps.agentConnectors ?? agentConnectors;
  const loaded = loadBenchConfig(resolve(cwd, file), { connectors });
  if (!loaded.ok) {
    const n = loaded.errors.length;
    err(`bench: ${file} has ${n} problem${n === 1 ? "" : "s"}:`);
    for (const e of loaded.errors) err(`  - ${e}`);
    return 2;
  }
  if (loaded.kind === "agent") {
    if (command === "plan") {
      return usage(
        `${file} is an agent config; plan only sizes command configs, agent runs are a fixed tally`,
      );
    }
    const config = loaded.config;
    const seed =
      seedText !== undefined
        ? Number(seedText)
        : (config.seed ?? Math.floor(Math.random() * 2 ** 31));
    const [A, B] = config.candidates;
    const slots = 2 * config.tasks.length * config.repeats;
    err(
      `bench: tally of ${B.name} (${B.model}) and ${A.name} (${A.model}): ${count(slots)} agent runs, seed ${seed}`,
    );
    try {
      const report = await executeRun(
        {
          root: deps.root ?? cwd,
          runId: deps.runId,
          now: deps.now,
          commit: deps.commit,
          slotRunner: deps.slotRunner,
          log: err,
        },
        (ctx) =>
          driveAgentRun(
            {
              config,
              configHash: benchConfigHash(loaded),
              seed,
              root: deps.root ?? cwd,
              connectors,
              tempBase: deps.agentTempBase,
              log: err,
            },
            ctx,
          ),
      );
      out(report.display ?? report.record.verdict.text);
      return report.ok ? 0 : 1;
    } catch (e) {
      err(`bench: the run stopped with an error: ${message(e)}`);
      return 1;
    }
  }
  const config = loaded.config;
  for (const note of loaded.overrides) err(`bench: note: ${note}`);
  const randomSeed = () => Math.floor(Math.random() * 2 ** 31);
  const givenSeed = seedText !== undefined ? Number(seedText) : config.seed;
  const yours = config.candidates[config.candidates.length - 1]!;
  const rivals = config.candidates.slice(0, -1).map((c) => c.name);
  const learned = learnedStore(deps.learnDir ?? learnDir());
  if (command === "plan") {
    const seed = givenSeed ?? randomSeed();
    const runs = runsText !== undefined ? Number(runsText) : PILOT_RUNS;
    err(
      `bench: pilot of ${count(pilotSize(runs, config.items.length))} runs each of ${andList(config.candidates.map((c) => c.name))}, seed ${seed}`,
    );
    try {
      const advice = await executePlan({
        config,
        seed,
        runs,
        root: deps.root ?? cwd,
        runId: deps.runId,
        now: deps.now,
        slotRunner: deps.slotRunner,
        load: deps.load,
        sleep: deps.sleep,
        learned,
        log: err,
      });
      out(advice.text);
      return advice.ok ? 0 : 1;
    } catch (e) {
      err(`bench: the pilot stopped with an error: ${message(e)}`);
      return 1;
    }
  }
  const root = deps.root ?? cwd;
  let resume;
  try {
    resume = openResume({
      root,
      configHash: configHash(config),
      configPath: resolve(cwd, file),
      seed: givenSeed,
      newSeed: randomSeed,
      codeKey: (deps.codeKey ?? gitCodeKey)(root),
      busyCheck: config.busyCheck ?? "auto",
    });
  } catch (e) {
    err(`bench: could not read the stored runs of a stopped run (${message(e)}); starting fresh.`);
    resume = undefined;
  }
  const seed = resume?.seed ?? givenSeed ?? randomSeed();
  err(
    `bench: comparing ${yours.name} with ${rivals.join(", ")}, up to ${count(config.maxRuns)} runs, seed ${seed}`,
  );

  try {
    const report = await executeRun(
      {
        root: deps.root ?? cwd,
        runId: deps.runId,
        now: deps.now,
        commit: deps.commit,
        slotRunner: deps.slotRunner,
        log: err,
      },
      async (ctx) => {
        const result = await compareAll({
          config,
          seed,
          runSlot: ctx.runSlot,
          load: deps.load,
          sleep: deps.sleep,
          learned,
          ...(resume ? { resume } : {}),
        });
        return commandReport(config, seed, result);
      },
    );
    out(report.display ?? report.record.verdict.text);
    return report.ok ? 0 : 1;
  } catch (e) {
    err(`bench: the run stopped with an error: ${message(e)}`);
    return 1;
  }
}
