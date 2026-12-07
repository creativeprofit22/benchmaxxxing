import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fetch } from "../connect/fresh.ts";
import { executeFresh } from "./fresh.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bmx-cli-fresh-"));
  temps.push(dir);
  return dir;
}

const FIXTURES = join(import.meta.dir, "..", "connect", "fixtures", "fresh");
const ROUTES: Record<string, string> = {
  "https://registry.npmjs.org/typescript": "npm-typescript.json",
  "https://registry.npmjs.org/bun": "npm-bun.json",
  "https://nodejs.org/dist/index.json": "node-index.json",
  "https://crates.io/api/v1/crates/serde": "crates-serde.json",
  "https://pypi.org/pypi/requests/json": "pypi-requests.json",
};
const fixtureFetch: Fetch = async (url) => {
  const file = ROUTES[url] ?? "npm-not-found.json";
  return new Response(readFileSync(join(FIXTURES, file)), { status: ROUTES[url] ? 200 : 404 });
};
const offlineFetch: Fetch = async () => {
  throw new TypeError("fetch failed");
};
const NOW = Date.UTC(2026, 11, 7, 12);

function sampleProject(): string {
  const dir = tempDir();
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      packageManager: "bun@1.4.5",
      engines: { node: ">=22" },
      devDependencies: { typescript: "7.0.2", gone: "^1.0.0" },
    }),
  );
  writeFileSync(join(dir, "Cargo.toml"), '[dependencies]\nserde = "1.0.200"\n');
  writeFileSync(join(dir, "requirements.txt"), "requests==2.34.0\n");
  writeFileSync(
    join(dir, "bench.json"),
    JSON.stringify({
      rivals: [{ name: "old-ts", registry: "npm", package: "typescript", pinned: "5.9.3" }],
    }),
  );
  return dir;
}

test("groups items by how far behind they are, with a risk note on each major jump", async () => {
  const dir = sampleProject();
  const text = await executeFresh({
    path: dir,
    label: "demo",
    root: tempDir(),
    fetch: fixtureFetch,
    now: () => NOW,
    bunVersion: "1.3.9",
  });
  expect(text).toBe(
    [
      "demo: 2 major behind, 3 minor or patch behind, 2 current, 1 could not check.",
      "",
      "Major behind:",
      "  Node 22 → 26.14.0 (Node (engines.node minimum), package.json, range, not locked)",
      "    Risk: a new major runtime can change behaviour for every project on this machine.",
      "  old-ts 5.9.3 → 7.0.2 (rival on npm, bench.json)",
      "    Risk: benchmarking against an old rival can show a win that isn't real.",
      "",
      "Minor or patch behind:",
      "  Bun 1.3.9 → 1.4.5 (runtime on this machine, installed)",
      "  serde 1.0.200 → 1.0.229 (Cargo dependency, Cargo.toml, range, not locked)",
      "  requests 2.34.0 → 2.34.2 (Python dependency, requirements.txt)",
      "",
      "Current:",
      "  Bun 1.4.5 (runtime, packageManager, package.json)",
      "  typescript 7.0.2 (npm dev dependency, package.json, range, not locked)",
      "",
      "Could not check:",
      "  gone 1.0.0: not found on npm (npm dev dependency, package.json, range, not locked)",
      "",
      "Nothing was changed; upgrading is your call.",
    ].join("\n"),
  );
});

test("a major dependency jump gets the dependency risk note", async () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ dependencies: { typescript: "5.0.0" } }),
  );
  const text = await executeFresh({
    path: dir,
    root: tempDir(),
    fetch: fixtureFetch,
    now: () => NOW,
  });
  expect(text).toContain(
    "typescript 5.0.0 → 7.0.2 (npm dependency, package.json, range, not locked)\n    Risk: big jump: expect breaking changes; read its release notes before upgrading.",
  );
});

test("offline, it says so and shows the age of the cached results", async () => {
  const dir = sampleProject();
  const root = tempDir();
  mkdirSync(join(root, ".gg"));
  writeFileSync(
    join(root, ".gg", "fresh-cache.json"),
    JSON.stringify({
      version: 1,
      entries: {
        "npm:typescript": { latest: "7.0.2", fetchedAt: NOW - 30 * 3_600_000 },
        "npm:bun": { latest: "1.4.5", fetchedAt: NOW - 50 * 3_600_000 },
      },
    }),
  );
  const text = await executeFresh({
    path: dir,
    label: "demo",
    root,
    fetch: offlineFetch,
    now: () => NOW,
  });
  expect(text.split("\n").slice(0, 2)).toEqual([
    "demo: 1 major behind, 0 minor or patch behind, 2 current, 4 could not check.",
    "Offline: showing cached results from 50 hours ago.",
  ]);
  expect(text).toContain("  requests 2.34.0: offline, never looked up");
});

test("an empty folder says there is nothing to check", async () => {
  const text = await executeFresh({
    path: tempDir(),
    label: "empty",
    root: tempDir(),
    fetch: fixtureFetch,
  });
  expect(text.split("\n")[0]).toStartWith("empty: nothing to check.");
});

test("rival config problems are listed", async () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, "b.json"),
    JSON.stringify({ rivals: [{ name: "x", registry: "npm", package: "x", pinned: "*" }] }),
  );
  const text = await executeFresh({
    path: join(dir, "b.json"),
    label: "b.json",
    root: tempDir(),
    fetch: fixtureFetch,
  });
  expect(text).toContain(
    'Config problems (those rivals were skipped):\n  - b.json: rivals[0].pinned: expected an exact version like "1.2.3", got "*"',
  );
});
