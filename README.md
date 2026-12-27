# benchmaxxxing

Proprietary. All rights reserved. See [LICENSE](LICENSE).

## Racing tools against each other

`bun bin/bench.ts run examples/rivals.sample.json` races up to 8 commands: the last one is yours, every earlier one a rival. The result prints as Markdown tables (🟢 better, ⚪ about even, 🔴 worse, ❔ not sure), with a "Runs that worked" tally when `onFailure` is `"count"`. A command can report its own number by printing `BENCH <name>=<number>` and naming it as the `metric`; `before`/`after` steps, `setup`/`teardown` and a `version` check per candidate cover cold/warm runs, clean-up and pinned versions. Run `bench plan` first to size `maxRuns`. AGENTS.md lists every field.

## Self-adjusting runs

`bench run` and `bench plan` tune themselves to the machine; no settings needed.

- **Busy checks:** bench measures how busy the machine is when idle, waits for a quiet moment before each run and re-does runs that were disturbed. If a command always looks busy while it runs, bench checks only before its runs.
- **Time limits:** they come from how long good runs of the same command take, now or earlier, and never go below 30 seconds.
- **Resume:** if `bench run` stops early, run it again with the same config and code (inside a git repo) and it reuses the finished runs.

**When to override:** rarely. Set `busyCheck` to `"before"` for commands that launch apps with helper processes outside their own process tree. Set `timeoutFactor` only if normal runs vary so much that they hit the time limit. When a config sets either key, bench prints a note saying what it overrides; delete the key to return to automatic.
