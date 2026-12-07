import { describe, expect, test } from "bun:test";
import { extractRefs, findProblems } from "./check-agents.ts";

describe("extractRefs", () => {
  test("reads scripts, bun paths and bare paths with their lines", () => {
    const doc = [
      "# Title",
      "- `bun run test`: tests. `bun run affected [base]` too.",
      "- `bun scripts/affected.ts --failed-only` and `./scripts/x.ts`",
      "- lockfile `bun.lock`, config `.oxfmtrc.json`, folder `src/run`",
    ].join("\n");
    expect(extractRefs(doc)).toEqual([
      { kind: "script", value: "test", line: 2 },
      { kind: "script", value: "affected", line: 2 },
      { kind: "path", value: "scripts/affected.ts", line: 3 },
      { kind: "path", value: "scripts/x.ts", line: 3 },
      { kind: "path", value: "bun.lock", line: 4 },
      { kind: "path", value: ".oxfmtrc.json", line: 4 },
      { kind: "path", value: "src/run", line: 4 },
    ]);
  });
  test("ignores commands, placeholders, globs, scratch and plain words", () => {
    const doc =
      "`bun install` `bun test` `bun run <script>` `scripts/check-*.ts` `*.real.test.ts` " +
      "`.gg/last-failed.json` `.gg/` `.ts` `core` `tsc --noEmit` `oxfmt --check` `https://x.dev/a`";
    expect(extractRefs(doc)).toEqual([]);
  });
  test("skips home-folder and absolute paths but keeps repo paths", () => {
    const doc =
      "`~/.gg/commands/` `E:/Projects/x.ts` `E:\\Projects\\x.ts` `/usr/local/bin` " +
      "`.gg/commands/` `commands/bench.md`";
    expect(extractRefs(doc)).toEqual([{ kind: "path", value: "commands/bench.md", line: 1 }]);
  });
});

describe("findProblems", () => {
  const scripts = ["test", "check"];
  const exists = (p: string) => p === "scripts/check.ts";

  test("clean doc has no problems", () => {
    const refs = extractRefs("`bun run test` `bun run check` `scripts/check.ts`");
    expect(findProblems(refs, scripts, exists)).toEqual([]);
  });
  test("missing script is reported with its line and blames the doc", () => {
    const refs = extractRefs("`bun run test` `bun run check`\n`bun run deploy`");
    const problems = findProblems(refs, scripts, exists);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith('AGENTS.md:2  names "bun run deploy"');
    expect(problems[0]).toContain("fix or remove this line in AGENTS.md");
  });
  test("missing path is reported with its line and blames the doc", () => {
    const refs = extractRefs("`bun run test` `bun run check`\n\n`bun scripts/gone.ts`");
    const problems = findProblems(refs, scripts, exists);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith('AGENTS.md:3  names "scripts/gone.ts", which does not exist');
    expect(problems[0]).toContain("fix or remove this line in AGENTS.md");
  });
  test("unmentioned script is reported and asks for a doc entry", () => {
    const problems = findProblems(extractRefs("`bun run test`"), scripts, exists);
    expect(problems).toEqual([
      'AGENTS.md  never mentions package.json script "check". Read what it does and add a one-line entry under Scripts.',
    ]);
  });
});
