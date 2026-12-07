import { expect, test } from "bun:test";
import { findMentions, isAllowed } from "./check-agent-isolation.ts";

test("only the GG Coder connector files and the registry may name it", () => {
  expect(isAllowed("src/connect/ggcoder.ts")).toBe(true);
  expect(isAllowed("src\\connect\\ggcoder.test.ts")).toBe(true);
  expect(isAllowed("src/connect/connectors.ts")).toBe(true);
  expect(isAllowed("src/connect/agent.ts")).toBe(false);
  expect(isAllowed("src/cli/ggcoder.ts")).toBe(false);
  expect(findMentions("src/connect/ggcoder.ts", "const GGCODER = 1;")).toEqual([]);
});

test("names in code, strings and comments are found; import paths are not", () => {
  const src = [
    'import { x } from "./ggcoder.ts";',
    'const m = await import("../connect/ggcoder.ts");',
    "// talks to GG Coder",
    'const name = "ggcoder";',
    "const gg_coder_ok = 1;",
    "ggcoderConnector();",
  ].join("\n");
  expect(findMentions("src/cli/x.ts", src).map((m) => m.split("  ")[0])).toEqual([
    "src/cli/x.ts:3",
    "src/cli/x.ts:4",
    "src/cli/x.ts:6",
  ]);
});
