import { expect, test } from "bun:test";
import { mergeFailures, parseJUnitFailures } from "./failed-reporter.ts";

const SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="3" failures="2">
  <testsuite name="src/a.test.ts" file="src/a.test.ts" tests="3" failures="2">
    <testsuite name="outer" file="src/a.test.ts" line="2">
      <testsuite name="inner" file="src/a.test.ts" line="2">
        <testcase name="fails (x)" classname="inner &gt; outer" file="src/a.test.ts" line="2">
          <failure type="AssertionError" message="nope">AssertionError</failure>
        </testcase>
      </testsuite>
      <testcase name="ok" classname="outer" file="src/a.test.ts" line="2" assertions="0" />
    </testsuite>
    <testcase name="top &amp; &lt;fail&gt;" classname="" file="src/a.test.ts" line="3">
      <failure type="Error" message="boom">Error: boom</failure>
    </testcase>
    <testcase name="passes" classname="" file="src/a.test.ts" line="4">
    </testcase>
  </testsuite>
</testsuites>`;

test("parses failed testcases with describe-prefixed names", () => {
  expect(parseJUnitFailures(SAMPLE)).toEqual([
    { file: "src/a.test.ts", name: "outer inner fails (x)" },
    { file: "src/a.test.ts", name: "top & <fail>" },
  ]);
});

test("no failures gives an empty list", () => {
  expect(parseJUnitFailures("<testsuites></testsuites>")).toEqual([]);
});

test("merging removes duplicates", () => {
  const a = { file: "f", name: "n" };
  expect(mergeFailures([a], [a, { file: "f", name: "m" }])).toEqual([a, { file: "f", name: "m" }]);
});
