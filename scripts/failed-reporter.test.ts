import { expect, test } from "bun:test";
import {
  fallbackFailures,
  mergeFailures,
  parseJUnitFailures,
  parseJUnitSuiteFiles,
} from "./failed-reporter.ts";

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

const files = ["src/core/a.test.ts", "src/core/b.test.ts"];

test("suite files are read back with forward slashes", () => {
  const xml = `<testsuites><testsuite name="x" file="src\\core\\a.test.ts" tests="1"></testsuite></testsuites>`;
  expect(parseJUnitSuiteFiles(xml)).toEqual(["src/core/a.test.ts"]);
});

test("fallback records nothing for a passing run", () => {
  expect(fallbackFailures(files, 0, null)).toEqual([]);
});

test("fallback records every file as a whole-file failure when no JUnit was written", () => {
  expect(
    fallbackFailures(
      files.map((f) => `./${f}`),
      1,
      null,
    ),
  ).toEqual([
    { file: "src/core/a.test.ts", name: "" },
    { file: "src/core/b.test.ts", name: "" },
  ]);
});

test("fallback records only files missing from the JUnit report", () => {
  const parsed = {
    failures: [{ file: "src/core/a.test.ts", name: "t" }],
    suiteFiles: ["src/core/a.test.ts"],
  };
  expect(fallbackFailures(files, 1, parsed)).toEqual([{ file: "src/core/b.test.ts", name: "" }]);
});

test("fallback records every file when the run failed but nothing explains it", () => {
  const parsed = { failures: [], suiteFiles: files };
  expect(fallbackFailures(files, 1, parsed)).toHaveLength(2);
});

test("fallback adds nothing when JUnit failures cover every file", () => {
  const parsed = { failures: [{ file: "src/core/a.test.ts", name: "t" }], suiteFiles: files };
  expect(fallbackFailures(files, 1, parsed)).toEqual([]);
});
