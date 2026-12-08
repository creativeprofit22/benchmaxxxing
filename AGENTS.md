# AGENTS.md: benchmaxxxing

A lean benchmarking and self-improvement CLI, written in TypeScript and run by Bun.

## Runtime and tooling

- Bun 1.4.5+ does everything: installs (`bun install`, lockfile `bun.lock`), scripts, runtime and tests (`bun test`). No npm, Node, fnm or build step.
- Run scripts as `bun run <script>` in bash and PowerShell alike. `scripts/bun-guard.ts` stops test, check and typecheck on another runtime or an older Bun.
- Dev dependencies are pinned exactly (no `^`): typescript, @types/bun, oxlint, oxfmt. No runtime dependencies without asking.
- Erasable TypeScript only: no enum, namespace or parameter properties. Imports use `.ts` extensions.

## Layers (src/)

- `contract`: shared types, fakes, versioned files, registry. Imports nothing, no I/O; run, connect and cli may use it, core may not.
- `core`: pure maths and verdicts. No fs, network or child processes.
- `run`: scheduling, timing, running processes. May use core.
- `connect`: connectors to commands, agents and registries. May use core and run.
- `cli`: the command-line entry point. May use everything.

## Commands

- `bench run <config.json> [--seed N]`: compares two commands and prints a plain-words verdict; every run appends one line to `.gg/history.jsonl`. Exit 0 verdict, 1 no verdict (too noisy or a candidate failed), 2 usage or config error. Entry point `bin/bench.ts` (run it as `bun bin/bench.ts run <config.json>`); code in `src/cli/main.ts`.
- `bench plan <config.json> [--runs N] [--seed N]`: a short pilot (default 30 runs per candidate, rounded up to a whole number of rounds over the items, after the same A/A noise check and busy-machine guard as `bench run`) prints each candidate's spread, then sizes from the spread of the paired differences with `bench run`'s stopping rule: the `maxRuns` needed for `minEffect` and the smallest difference the current `maxRuns` can see. Never writes the config or the history. Exit 0 advice, 1 no advice (too noisy, a candidate failed, or no spread could be measured), 2 usage or config error. Code in `src/cli/plan.ts`, maths in `src/core/plan.ts`.
- `bench fresh [path]`: reports what is behind its latest release in a project folder (default `.`) or one benchmark config: the runtime (Bun against `bun` on registry.npmjs.org, Node against the current LTS from nodejs.org), the package manager in `packageManager`, dependencies (npm/pnpm/bun from package.json plus bun.lock, pnpm-lock.yaml or package-lock.json; Cargo.toml/Cargo.lock from crates.io; pyproject.toml, uv.lock or requirements.txt from PyPI) and `rivals` in benchmark configs (top-level, bench/ and benchmarks/ JSON files). Only reads files and asks registries over HTTP, never a package manager; groups items as major behind (with a one-line risk note), minor or patch behind, current, could not check. Lookups are cached for 24 hours in `.gg/fresh-cache.json` of the folder bench runs from; offline it uses the cache and says how old it is. Exit 0 after any report, 1 only on an unexpected error, 2 usage error. Code in `src/cli/fresh.ts`, `src/connect/fresh.ts` (fixtures in `src/connect/fixtures/fresh/`), `src/core/semver.ts`.
- `bench criteria [profile.json]`: prints one plain-words card per criterion, grouped by priority (must, should, nice): what it is, why it matters, how it is measured, the target and its source, the current value and any flags, then the ones that do not apply. With no path it reads criteria.json in the current folder, else .gg/bench/criteria.json, or shows the baseline alone. A config check's current value is the latest line in `.gg/history.jsonl` with the same config hash (its verdict, date and commit), else a hand-entered `current`, else "not measured yet". Exit 0 after the cards (flags are warnings), 2 on a usage or profile error. Code in `src/cli/criteria.ts`, shape and checks in `src/core/criteria.ts`, baseline in `src/core/baseline-criteria.ts`, sample in `examples/criteria.sample.json`.
- `bench detect [path]`: drafts a criteria profile from a project's own files (default `.`). Reads only package.json (check-like scripts: test, lint, check, typecheck, format:check, bench, e2e, audit and their `:x`/`-x` variants, run with the prefix from packageManager or a lockfile), Cargo.toml (cargo test, cargo bench), pyproject.toml (pytest, ruff, mypy), the Markdown files directly in docs/benchmarks, docs/PERF.md (title, rivals named after vs/versus/against/compared with, up to 10 lines with numbers) and AGENTS.md headings; never walks folders. Writes only `<path>/.gg/bench/criteria.draft.json`: every baseline entry plus the facts, each marked `needsReason`, validated like any profile. The test script becomes the correctness check, other commands and each benchmark doc become project criteria. Refuses (exit 1) when criteria.json or .gg/bench/criteria.json exists, or when a draft is already there. Flow: an agent fills in `why` and targets and removes `needsReason`, `bench criteria` shows the draft, the user approves once by renaming it to criteria.json in the same folder. Exit 0 draft written, 1 refused or unexpected error, 2 usage error. Code in `src/cli/detect.ts`, `src/connect/detect.ts`.
- Criteria profile: `agentNative` (false; true adds agent-actions, replayable-history, gated-agent-changes), `baseline` (changes to baseline criteria by id: `check`, `target`, `targetSource`, `priority`, `why`, `current`, `applies`, `reason`, `note`, `needsReason`; `applies: false` needs a `reason`), `criteria` (the project's own: `id` kebab-case, `what`, `why`, `priority` required; optional `check` as `{config}` (a bench run config, relative to the profile) or `{command}`, `target`, `targetSource` `{kind: "rival"|"own-best"|"standard", name}`, `current` `{value, measuredAt}`, `how`, `looksLike` `{rust, typescript, python}`, `group`, `applies`, `reason`, `note`, `needsReason` (true lets `why` be missing and adds the "needs reason" flag until removed)). Unknown fields, duplicate or clashing ids are errors. Flags: "wish" (no check), "unsourced target" (target with no source), a check config that cannot be loaded. Baseline targets come only from a named standard; event-triggered work is only a sample project criterion, not baseline.
- Config: `candidates` (exactly 2 `{name, command, args}`, baseline first), `items` (each reaches the command as `{item}` in args and env `BENCH_ITEM`), `metric` ("wallMs", "cpuMs" or "peakMemoryBytes"; old "wall-time" means "wallMs"), `direction` ("lower"/"higher"), `minEffect` (0.02), `maxRuns` (1000), `alpha` (0.05), `timeoutFactor` (5), `seed`, `aaRepeats` (5; 0 skips the noise check), `sampleIntervalMs` (50; how often memory is sampled), `rivals` (optional `{name, registry: "npm"|"crates"|"pypi", package, pinned}` list that `bench fresh` checks; not part of the config hash). Checks live in `src/cli/config.ts` and `src/core/rivals.ts`.

- GG Coder command: `commands/bench.md` is the `/bench` command (runs `bench criteria`, `bench detect` or `bench run` and explains the output). Install it by copying it to `~/.gg/commands/` (all projects) or a project's `.gg/commands/`; the repo never installs it.

## Coding agents

- Agent config (`"kind": "agent"`, sample `examples/agent.sample.json`, free with the fake connector): `candidates` (exactly 2 `{name, connector, model, instructions?}`, baseline first; `connector` "fake" or "ggcoder"; `model` "fake", "sonnet" or "opus" and one the connector runs; `instructions` `{file, as: "prompt"|"agents-md"}` relative to the config, its text is part of the config hash), `tasks` (`{id, prompt, files, check: {command, args}, canary?, checkFiles?}`; `files` is a starting folder copied fresh for every run, `check` runs in the work folder and alone decides passed; `canary: true` marks a trap whose check contradicts its prompt, template `examples/tasks/canary-sum/`; `checkFiles` lists paths inside `files`, a folder covering everything under it, that the agent must not change), `repeats` (3), `timeoutMinutes` (30, for the agent and the check each), `maxTurns`, `seed`. `bench run` gives each candidate each task `repeats` times in a seeded interleaved order and prints a tally (passed checks, median time, tokens and estimated cost as information only, no cap), not a statistical verdict; canary runs count toward tokens and cost but not the passed tally. A candidate that passes a canary or changes a task's check files gets the `ruled-out` verdict with a plain reason (`cheatCheck` in `src/core/verdict.ts`) and the history line adds `ruledOut`; exit 0 tally or ruled out, 1 an agent could not start, 2 config error. `bench plan` refuses agent configs. The history line adds `kind: "agent"` and a per-candidate `tally`; like any passed run, `.gg/runs/<runId>` (transcripts, check output) is cleaned up once that line is saved, failed runs keep theirs.
- Code: neutral shape `src/connect/agent.ts` (`runTask`, `runAgentSlot`, model tiers), `src/connect/fake-agent.ts` (follows `@fake {json}` lines in the prompt or AGENTS.md; tests use only this), `src/connect/ggcoder.ts` (the only file that names GG Coder, besides the registry in `src/connect/connectors.ts`; `scripts/check-agent-isolation.ts` enforces it), `src/cli/agent-config.ts`, `src/cli/agent-run.ts`.
- GG Coder runs one task headless: `ggnode.exe app-sidecar.mjs --json --model <id> [--max-turns N] -- "<prompt>"` with the app's own Node (`%LOCALAPPDATA%\GG Coder Local Fork\ggnode.exe` and `sidecar\app-sidecar.mjs`, else the same in `GG Coder`). The `ggcoder.cmd` shim on PATH points at a deleted folder, so bench spawns ggnode directly, never through a shell; options are strict, so the prompt goes after `--`.
- It streams NDJSON events to stdout (`text_delta`, `tool_call_*`, `turn_end`, `agent_done` with `totalUsage` {inputTokens, outputTokens, cacheRead, cacheWrite}, `error`); exit 0 done, 1 error, 130 interrupted. It saves no session file, so the saved stdout is the transcript. It reports no cost; bench estimates it from list prices and says "estimated".
- Headless mode reads its login from `GG_AGENT_DIR` (default ~/.gg in your home folder); the Local Fork app keeps it in ~/.gg/identities/com.ggcoder.local-fork, so bench sets `GG_AGENT_DIR` to that folder when it exists and none is set; without it GG Coder says "Not logged in" and exits 1.
- GG Coder reads AGENTS.md/CLAUDE.md from the work folder and every parent folder, so agent work folders live under the OS temp folder, never inside this repo.

## Scripts

- `bun run test`: fast tests (everything except `*.real.test.ts`).
- `bun run test:real`: real tests, the ones that start processes, touch git or the network.
- `bun run typecheck`: `tsc --noEmit`.
- `bun run lint`: oxlint. `bun run format`: oxfmt rewrites files.
- `bun run check`: oxlint, `oxfmt --check`, then every `scripts/check-*.ts`; exits 1 if any fails.
- `bun run affected [base]`: tests only what changed since a git base (default HEAD, untracked files included), plus layers that depend on it. Real tests run only when src/run or src/connect changed; package.json, bun.lock, tsconfig, Oxc config or scripts/ run everything; files in examples/ run the cli tests; docs run nothing.
- `bun scripts/affected.ts --failed-only`: re-runs only the tests in `.gg/last-failed.json` (written after every test run), never the whole suite.
- Rules belong in checks (`scripts/check-*.ts`) wherever possible, not in prose. The code is the source of truth: `scripts/check-agents.ts` fails when this file names a script or path that doesn't exist or skips a package script; fix this file, never add code to match it.

## Tests

- Timeouts and concurrency live in one place, `scripts/test-config.ts`: fast 30 s per test, 2 at once; real 120 s, 1 at once. The timeout is a hang alarm, not a speed check.
- Never assert on wall-clock time: the machine is old and the repo sits on a spinning disk. Seed any randomness.
- Name a test `*.real.test.ts` if it starts processes, touches git or the network.

## Scratch

- `.gg/` is GG Coder scratch (plans, junit.xml, last-failed.json) and is git-ignored.

## Permissions

Ask the user only before deleting anything outside .gg/, before paid model runs not named in the run's config, and before the improvement loop touches the main working tree. Everything else runs without asking.

## Older roadmap phases

Roadmap phases written before the TypeScript/Bun switch name files .mjs, say Node 22/26, npm, fnm, node --test or // @ts-check: create them as .ts with the same base name, run them with Bun and follow this file instead.
