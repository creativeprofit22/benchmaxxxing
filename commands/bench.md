---
argument-hint: [config.json or criteria profile — optional]
description: Run benchmaxxxing's bench CLI (criteria, detect or run) and explain its output in plain words.
allowed-tools: Bash, Read
---

# Bench

A thin front door to the `bench` CLI. This file holds no thresholds, formulas or keep/undo rules; those live in the CLI's code.

## How to call the CLI

Use `bench <cmd>` if `bench` is on PATH, else `bun E:/Projects/benchmaxxxing/bin/bench.ts <cmd>`. Run it from the current project folder. Use only `bench criteria`, `bench detect` and `bench run`; no other subcommands.

Do not ask for approval between steps.

## With no arguments

1. If `.gg/bench/criteria.draft.json` exists in the current folder, run `bench criteria .gg/bench/criteria.draft.json` and pass on the next steps the CLI prints. Do not suggest `bench detect .`; a draft is already there.
2. Otherwise run `bench criteria`. If it shows only the baseline (no criteria.json yet), say so and suggest `bench detect .` to draft a profile. Run `bench detect .` only if the owner asks for it.
3. Explain the cards as below.

## With a path (`$ARGUMENTS`)

Read the file and choose by its top-level JSON keys, never by its name or folder (benchmark configs may live in `.gg/bench/` too):

1. It has `candidates`: it is a benchmark config. Run `bench run $ARGUMENTS` with Bash in the background; it can take a while. Wait for it to finish, read the full output and its exit code, then explain the result as below.
2. Otherwise, it has `criteria`, `baseline` or `agentNative`: it is a criteria profile. Run `bench criteria $ARGUMENTS` and explain the cards as below.
3. Neither, or the file is missing or not valid JSON: say so and stop.

## Explaining the output

- Quote the CLI's verdict, numbers and exit code exactly as printed. `bench run` prints Markdown tables (a bold headline, a 🟢/⚪/🔴/❔ legend, then sections such as "⚡", "✅ Runs that worked" and "📊 Other readings"): pass the headline and tables on as printed; only the "All items (tested)" row is a tested answer, item rows and other readings are information only.
- Say in plain words what they mean for the owner, and give the next step the CLI itself suggests, if any.
- Never compute, round, re-derive or reinterpret any number, and never add your own pass/fail judgement.
- If the output has `bench: note:` lines (a config setting overrides the automatic behaviour), pass them on. Do not edit the config unless the owner asks.
- If a line is unclear, say so and show that line as printed.
- Keep it short: the verdict first, then at most a few bullets.
