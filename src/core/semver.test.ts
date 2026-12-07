import { expect, test } from "bun:test";
import { classify, compareCore, minFromRange, parseVersion } from "./semver.ts";

const v = (text: string) => parseVersion(text);

test("parses full, short, v-prefixed and Python versions", () => {
  expect(v("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, pre: "" });
  expect(v("v1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, pre: "" });
  expect(v("1.2")).toEqual({ major: 1, minor: 2, patch: 0, pre: "" });
  expect(v("22")).toEqual({ major: 22, minor: 0, patch: 0, pre: "" });
  expect(v("2.31.0")).toEqual({ major: 2, minor: 31, patch: 0, pre: "" });
  expect(v("1.2.3+build.5")).toEqual({ major: 1, minor: 2, patch: 3, pre: "" });
  expect(v("1.2.3-beta.1")?.pre).toBe("beta.1");
  expect(v("2.0.0rc1")?.pre).toBe("rc1");
  expect(v("2.0.post1")?.pre).toBe("");
  expect(v("1.2.3.4")).toEqual({ major: 1, minor: 2, patch: 3, pre: "" });
});

test("rejects text that is not a version", () => {
  for (const text of ["", "latest", "abc", "1..2", "^1.2.3", ">=1"]) expect(v(text)).toBeNull();
});

test("finds the lowest version in a range", () => {
  expect(minFromRange("^1.2.3")).toBe("1.2.3");
  expect(minFromRange("~1.2")).toBe("1.2");
  expect(minFromRange(">=22")).toBe("22");
  expect(minFromRange(">=22.0.0 <23")).toBe("22.0.0");
  expect(minFromRange("==2.31.0")).toBe("2.31.0");
  expect(minFromRange("bun@1.4.5")).toBe("1.4.5");
  expect(minFromRange("1.x")).toBe("1");
  expect(minFromRange("7.0.2")).toBe("7.0.2");
  expect(minFromRange("!=1.5,>=1.2")).toBe("1.2");
  expect(minFromRange("<2.0.0 >=1.4")).toBe("1.4");
  expect(minFromRange(">= 1.2, < 2")).toBe("1.2");
  expect(minFromRange("~=1.4.2")).toBe("1.4.2");
  expect(minFromRange("^1.2.0 || ^2.0.0")).toBe("1.2.0");
});

test("ranges with only an upper limit or exclusion pin nothing", () => {
  for (const text of ["<2", "<=2.0.0", "!=1.5", "<2, !=1.5"]) {
    expect(minFromRange(text)).toBeNull();
  }
});

test("ranges that name no registry version give null", () => {
  for (const text of [
    "*",
    "latest",
    "workspace:*",
    "file:../x",
    "link:../x",
    "npm:other@1.0.0",
    "git+https://github.com/a/b.git",
    "github:a/b",
    "a/b",
    "https://example.com/x.tgz",
    "",
  ]) {
    expect(minFromRange(text)).toBeNull();
  }
});

test("classifies how far behind a pinned version is", () => {
  expect(classify(v("1.2.3"), v("2.0.0"))).toBe("major");
  expect(classify(v("1.2.3"), v("1.3.0"))).toBe("minor");
  expect(classify(v("1.2.3"), v("1.2.4"))).toBe("patch");
  expect(classify(v("1.2.3"), v("1.2.3"))).toBe("current");
  expect(classify(v("1.3.0"), v("1.2.9"))).toBe("ahead");
  expect(classify(null, v("1.0.0"))).toBe("unknown");
  expect(classify(v("1.0.0"), null)).toBe("unknown");
});

test("a 0.x minor bump counts as major, a 0.x patch as patch", () => {
  expect(classify(v("0.4.1"), v("0.5.0"))).toBe("major");
  expect(classify(v("0.4.1"), v("0.4.2"))).toBe("patch");
});

test("pre-release tags are ignored", () => {
  expect(classify(v("1.2.3-beta.1"), v("1.2.3"))).toBe("current");
  expect(classify(v("1.2.3"), v("1.2.3-rc.1"))).toBe("current");
  expect(compareCore(v("1.0.0")!, v("1.0.1")!)).toBeLessThan(0);
});
