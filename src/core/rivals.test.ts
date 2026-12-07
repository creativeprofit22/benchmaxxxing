import { expect, test } from "bun:test";
import { parseRivals } from "./rivals.ts";

test("valid rivals pass through", () => {
  const raw = [
    { name: "esbuild", registry: "npm", package: "esbuild", pinned: "0.25.0" },
    { name: "serde", registry: "crates", package: "serde", pinned: "1.0.200" },
    { name: "requests", registry: "pypi", package: "requests", pinned: "2.31.0" },
  ];
  expect(parseRivals(raw)).toEqual({ rivals: raw as never, errors: [] });
});

test("each problem names its field", () => {
  const { rivals, errors } = parseRivals([
    { name: "", registry: "maven", package: "x", pinned: "^1.0.0", extra: 1 },
    "nope",
  ]);
  expect(rivals).toEqual([]);
  expect(errors.slice(0, 4)).toEqual([
    "rivals[0].extra: unknown field, expected one of name, registry, package, pinned",
    'rivals[0].name: expected a non-empty string, got ""',
    'rivals[0].registry: expected "npm", "crates" or "pypi", got "maven"',
    'rivals[0].pinned: expected an exact version like "1.2.3", got "^1.0.0"',
  ]);
  expect(errors[4]).toStartWith('rivals[1]: expected an object like {"name": "esbuild"');
  expect(errors).toHaveLength(5);
});

test("rivals must be a list", () => {
  expect(parseRivals({}).errors[0]).toStartWith("rivals: expected a list of rivals");
});
