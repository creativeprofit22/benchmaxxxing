# benchmaxxxing

Proprietary. All rights reserved. See [LICENSE](LICENSE).

## Racing tools against each other

`bun bin/bench.ts run examples/rivals.sample.json` races up to 8 commands: the last one is yours, every earlier one a rival. The result prints as Markdown tables (🟢 better, ⚪ about even, 🔴 worse, ❔ not sure), with a "Runs that worked" tally when `onFailure` is `"count"`. A command can report its own number by printing `BENCH <name>=<number>` and naming it as the `metric`; `before`/`after` steps, `setup`/`teardown` and a `version` check per candidate cover cold/warm runs, clean-up and pinned versions. Run `bench plan` first to size `maxRuns`. AGENTS.md lists every field.
