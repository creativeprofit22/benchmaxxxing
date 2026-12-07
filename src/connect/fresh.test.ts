import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  CACHE_FILE,
  type Fetch,
  type FreshItem,
  latestFrom,
  lookupLatest,
  scanProject,
} from "./fresh.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function project(files: Record<string, string | object>): string {
  const dir = mkdtempSync(join(tmpdir(), "bmx-fresh-"));
  temps.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
  }
  return dir;
}
const pick = (items: FreshItem[], name: string) => items.filter((i) => i.name === name);
const brief = (i: FreshItem) => ({
  name: i.name,
  pinned: i.pinned,
  source: i.source,
  locked: i.locked,
  ...(i.skip ? { skip: i.skip } : {}),
});

test("a Bun project: packageManager, engines.bun, the installed Bun and bun.lock versions", () => {
  const dir = project({
    "package.json": {
      packageManager: "bun@1.4.5",
      engines: { bun: ">=1.3.0" },
      dependencies: { "left-pad": "^1.0.0", local: "workspace:*" },
      devDependencies: { typescript: "7.0.2", "@types/bun": "1.4.5" },
    },
    "bun.lock": `{
  "lockfileVersion": 2,
  "packages": {
    "@types/bun": ["@types/bun@1.4.5", "", {}, "sha512-x"],
    "left-pad": ["left-pad@1.3.0", "", {}, "sha512-y"],
    "typescript": ["typescript@7.0.2", "", {}, "sha512-z"],
  },
}
`,
  });
  const { items, problems } = scanProject(dir, { bunVersion: "1.4.4" });
  expect(problems).toEqual([]);
  expect(pick(items, "Bun").map((i) => [i.pinned, i.detail])).toEqual([
    ["1.4.5", "runtime, packageManager"],
    ["1.3.0", "runtime, engines.bun minimum"],
    ["1.4.4", "runtime on this machine"],
  ]);
  expect(items.filter((i) => i.kind === "dependency").map(brief)).toEqual([
    { name: "left-pad", pinned: "1.3.0", source: "bun.lock", locked: true },
    {
      name: "local",
      pinned: null,
      source: "package.json",
      locked: false,
      skip: "not on the registry (workspace:*)",
    },
    { name: "typescript", pinned: "7.0.2", source: "bun.lock", locked: true },
    { name: "@types/bun", pinned: "1.4.5", source: "bun.lock", locked: true },
  ]);
  expect(pick(items, "typescript")[0]!.detail).toBe("npm dev dependency");
  expect(items.some((i) => i.registry === "node")).toBe(false);
});

test("a pnpm project reads importers and cuts peer suffixes; Node from engines and .nvmrc", () => {
  const dir = project({
    "package.json": {
      packageManager: "pnpm@9.1.0+sha512.abc",
      engines: { node: ">=22" },
      dependencies: { react: "^18.0.0", "react-dom": "^18.0.0" },
    },
    ".nvmrc": "v24.1.0\n",
    "pnpm-lock.yaml": `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      react:
        specifier: ^18.0.0
        version: 18.3.1
      react-dom:
        specifier: ^18.0.0
        version: 18.3.1(react@18.3.1)
`,
  });
  const { items } = scanProject(dir, { bunVersion: "1.4.5" });
  expect(items.map(brief)).toEqual([
    { name: "pnpm", pinned: "9.1.0", source: "package.json", locked: true },
    { name: "Node", pinned: "22", source: "package.json", locked: false },
    { name: "Node", pinned: "24.1.0", source: ".nvmrc", locked: true },
    { name: "react", pinned: "18.3.1", source: "pnpm-lock.yaml", locked: true },
    { name: "react-dom", pinned: "18.3.1", source: "pnpm-lock.yaml", locked: true },
  ]);
  expect(items[0]!.kind).toBe("tool");
  expect(items[1]!.registry).toBe("node");
});

test("package-lock.json, and the manifest range when the lockfile lacks a package", () => {
  const dir = project({
    "package.json": { dependencies: { a: "^2.1.0", b: "~3.0.0", c: "*", d: "github:x/y" } },
    "package-lock.json": {
      lockfileVersion: 3,
      packages: { "": {}, "node_modules/a": { version: "2.4.0" } },
    },
  });
  expect(scanProject(dir).items.map(brief)).toEqual([
    { name: "a", pinned: "2.4.0", source: "package-lock.json", locked: true },
    { name: "b", pinned: "3.0.0", source: "package.json", locked: false },
    {
      name: "c",
      pinned: null,
      source: "package.json",
      locked: false,
      skip: 'no version pinned ("*")',
    },
    {
      name: "d",
      pinned: null,
      source: "package.json",
      locked: false,
      skip: "not on the registry (github:x/y)",
    },
  ]);
});

test("Cargo.toml with Cargo.lock: registry versions, highest of several, path and git skipped", () => {
  const dir = project({
    "Cargo.toml": `[package]
name = "demo"
version = "0.1.0"

[dependencies]
serde = { version = "1.0", features = ["derive"] }
rand = "0.8"
json = { package = "serde_json", version = "1" }
mine = { path = "../mine" }
theirs = { git = "https://example.com/theirs" }

[dev-dependencies]
criterion = "0.5"

[target.'cfg(windows)'.dependencies]
winapi = "0.3"
`,
    "Cargo.lock": `version = 4

[[package]]
name = "serde"
version = "1.0.200"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "rand"
version = "0.7.3"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "rand"
version = "0.8.5"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "serde_json"
version = "1.0.120"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "mine"
version = "9.9.9"
`,
  });
  const { items } = scanProject(dir);
  expect(items.map((i) => ({ ...brief(i), pkg: i.pkg, detail: i.detail }))).toEqual([
    {
      name: "serde",
      pkg: "serde",
      pinned: "1.0.200",
      source: "Cargo.lock",
      locked: true,
      detail: "Cargo dependency",
    },
    {
      name: "rand",
      pkg: "rand",
      pinned: "0.8.5",
      source: "Cargo.lock",
      locked: true,
      detail: "Cargo dependency",
    },
    {
      name: "json",
      pkg: "serde_json",
      pinned: "1.0.120",
      source: "Cargo.lock",
      locked: true,
      detail: "Cargo dependency",
    },
    {
      name: "mine",
      pkg: "mine",
      pinned: null,
      source: "Cargo.toml",
      locked: false,
      skip: "not on the registry (path ../mine)",
      detail: "Cargo dependency",
    },
    {
      name: "theirs",
      pkg: "theirs",
      pinned: null,
      source: "Cargo.toml",
      locked: false,
      skip: "not on the registry (git https://example.com/theirs)",
      detail: "Cargo dependency",
    },
    {
      name: "criterion",
      pkg: "criterion",
      pinned: "0.5",
      source: "Cargo.toml",
      locked: false,
      detail: "Cargo dev dependency",
    },
    {
      name: "winapi",
      pkg: "winapi",
      pinned: "0.3",
      source: "Cargo.toml",
      locked: false,
      detail: "Cargo dependency",
    },
  ]);
  expect(items.every((i) => i.registry === "crates")).toBe(true);
});

test("pyproject.toml with uv.lock, then requirements.txt pins, then the manifest minimum", () => {
  const dir = project({
    "pyproject.toml": `[project]
name = "demo"
dependencies = ["Requests>=2.31", "numpy[extra] ; python_version > '3.9'", "Flask_Login==0.6.0"]

[dependency-groups]
dev = ["pytest>=8.0", { include-group = "x" }]
`,
    "uv.lock": `version = 1

[[package]]
name = "requests"
version = "2.32.3"
source = { registry = "https://pypi.org/simple" }

[[package]]
name = "demo"
version = "0.1.0"
source = { editable = "." }
`,
    "requirements.txt": "# pins\nflask-login==0.6.3\n-r other.txt\n",
  });
  expect(scanProject(dir).items.map((i) => ({ ...brief(i), detail: i.detail }))).toEqual([
    {
      name: "requests",
      pinned: "2.32.3",
      source: "uv.lock",
      locked: true,
      detail: "Python dependency",
    },
    {
      name: "numpy",
      pinned: null,
      source: "pyproject.toml",
      locked: false,
      skip: "no version pinned",
      detail: "Python dependency",
    },
    {
      name: "flask-login",
      pinned: "0.6.3",
      source: "requirements.txt",
      locked: true,
      detail: "Python dependency",
    },
    {
      name: "pytest",
      pinned: "8.0",
      source: "pyproject.toml",
      locked: false,
      detail: "Python dev dependency",
    },
  ]);
});

test("requirements.txt on its own", () => {
  const dir = project({ "requirements.txt": "requests==2.31.0  # http\nurllib3>=2\n" });
  expect(scanProject(dir).items.map(brief)).toEqual([
    { name: "requests", pinned: "2.31.0", source: "requirements.txt", locked: true },
    { name: "urllib3", pinned: "2", source: "requirements.txt", locked: false },
  ]);
});

test("benchmark configs with rivals: folder search, an explicit file, and rival problems", () => {
  const rival = { name: "esbuild", registry: "npm", package: "esbuild", pinned: "0.25.0" };
  const dir = project({
    "bench.json": { candidates: [], rivals: [rival] },
    "tsconfig.json": { rivals: [rival] },
    "notes.json": "not json",
    "benchmarks/py.json": {
      rivals: [{ name: "Requests", registry: "pypi", package: "Requests", pinned: "2.0" }],
    },
    "bench/bad.json": { rivals: [{ name: "x", registry: "maven", package: "x", pinned: "1" }] },
  });
  const all = scanProject(dir);
  expect(all.items.map((i) => [i.kind, i.name, i.pkg, i.pinned, i.source])).toEqual([
    ["rival", "esbuild", "esbuild", "0.25.0", "bench.json"],
    ["rival", "Requests", "requests", "2.0", "benchmarks/py.json"],
  ]);
  expect(all.problems).toEqual([
    'bench/bad.json: rivals[0].registry: expected "npm", "crates" or "pypi", got "maven"',
  ]);

  const one = scanProject(join(dir, "bench.json"));
  expect(one.items.map((i) => i.source)).toEqual(["bench.json"]);
  expect(scanProject(join(dir, "notes.json")).problems).toEqual([
    "notes.json: expected a JSON object (benchmark config)",
  ]);
});

test("scanning reads but never writes the project", () => {
  const dir = project({
    "package.json": { packageManager: "bun@1.4.5", dependencies: { a: "1.0.0" } },
    "bun.lock": '{ "packages": { "a": ["a@1.0.0"], }, }',
  });
  const before = readFileSync(join(dir, "bun.lock"), "utf8");
  scanProject(dir, { bunVersion: "1.4.5" });
  expect(readFileSync(join(dir, "bun.lock"), "utf8")).toBe(before);
});

// --- lookups, with recorded registry answers and no network ---

const FIXTURES = join(import.meta.dir, "fixtures", "fresh");
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
const ROUTES: Record<string, string> = {
  "https://registry.npmjs.org/typescript": "npm-typescript.json",
  "https://registry.npmjs.org/bun": "npm-bun.json",
  "https://registry.npmjs.org/@types%2fbun": "npm-types-bun.json",
  "https://nodejs.org/dist/index.json": "node-index.json",
  "https://crates.io/api/v1/crates/serde": "crates-serde.json",
  "https://pypi.org/pypi/requests/json": "pypi-requests.json",
};
type Call = { url: string; headers: Record<string, string> };
function fakeFetch(mode: "ok" | "offline" = "ok"): { fetch: Fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
    if (mode === "offline") throw new TypeError("fetch failed: getaddrinfo ENOTFOUND");
    const file = ROUTES[url];
    if (!file) {
      return new Response(readFileSync(join(FIXTURES, "npm-not-found.json")), { status: 404 });
    }
    return new Response(readFileSync(join(FIXTURES, file)), { status: 200 });
  };
  return { fetch, calls };
}
const item = (registry: FreshItem["registry"], pkg: string, pinned = "1.0.0"): FreshItem => ({
  kind: "dependency",
  registry,
  name: pkg,
  pkg,
  pinned,
  source: "test",
  detail: "test",
  locked: true,
});
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 7, 12);

test("recorded answers give each registry's latest stable version", () => {
  expect(latestFrom("npm", fixture("npm-typescript.json"))).toBe("7.0.2");
  expect(latestFrom("npm", fixture("npm-bun.json"))).toBe("1.4.5");
  // The newest LTS line, skipping v27 alphas and the non-LTS v25.
  expect(latestFrom("node", fixture("node-index.json"))).toBe("26.14.0");
  expect(latestFrom("crates", fixture("crates-serde.json"))).toBe("1.0.229");
  expect(latestFrom("pypi", fixture("pypi-requests.json"))).toBe("2.34.2");
  expect(latestFrom("npm", { "dist-tags": { latest: "2.0.0-beta.1" } })).toBeNull();
  expect(latestFrom("crates", { crate: { max_stable_version: null } })).toBeNull();
});

test("one request per package, with the right URLs and headers, then a cache file", async () => {
  const root = project({});
  const { fetch, calls } = fakeFetch();
  const items = [
    item("npm", "typescript"),
    item("npm", "typescript", "6.0.0"),
    item("npm", "@types/bun"),
    item("node", "node"),
    item("crates", "serde"),
    item("pypi", "requests"),
  ];
  const { lookups, offline } = await lookupLatest(items, { root, fetch, now: () => NOW });
  expect(offline).toBe(false);
  expect(calls.map((c) => c.url).sort()).toEqual(
    Object.keys(ROUTES)
      .filter((u) => !u.endsWith("/bun"))
      .sort(),
  );
  const header = (end: string) => calls.find((c) => c.url.endsWith(end))!.headers;
  expect(header("@types%2fbun").Accept).toBe("application/vnd.npm.install-v1+json");
  expect(header("serde")["User-Agent"]).toBe("benchmaxxxing bench fresh");
  expect(Object.fromEntries([...lookups].map(([k, v]) => [k, v.latest]))).toEqual({
    "npm:typescript": "7.0.2",
    "npm:@types/bun": "1.4.5",
    "node:lts": "26.14.0",
    "crates:serde": "1.0.229",
    "pypi:requests": "2.34.2",
  });
  const cache = JSON.parse(readFileSync(join(root, CACHE_FILE), "utf8"));
  expect(cache.version).toBe(1);
  expect(cache.entries["npm:typescript"]).toEqual({ latest: "7.0.2", fetchedAt: NOW });
});

test("skipped and unpinned items are never looked up", async () => {
  const { fetch, calls } = fakeFetch();
  const skipped = { ...item("npm", "local"), pinned: null, skip: "not on the registry" };
  const { lookups } = await lookupLatest([skipped], { root: project({}), fetch, now: () => NOW });
  expect(calls).toEqual([]);
  expect(lookups.size).toBe(0);
});

function cachedRoot(age: number): string {
  return project({
    [CACHE_FILE]: {
      version: 1,
      entries: { "npm:typescript": { latest: "7.0.1", fetchedAt: NOW - age } },
    },
  });
}

test("a cache entry under 24 hours old makes no request", async () => {
  const { fetch, calls } = fakeFetch();
  const root = cachedRoot(23 * HOUR);
  const { lookups } = await lookupLatest([item("npm", "typescript")], {
    root,
    fetch,
    now: () => NOW,
  });
  expect(calls).toEqual([]);
  expect(lookups.get("npm:typescript")).toEqual({
    latest: "7.0.1",
    fetchedAt: NOW - 23 * HOUR,
    stale: false,
  });
});

test("a stale cache entry is fetched again and replaced", async () => {
  const { fetch, calls } = fakeFetch();
  const root = cachedRoot(25 * HOUR);
  const { lookups } = await lookupLatest([item("npm", "typescript")], {
    root,
    fetch,
    now: () => NOW,
  });
  expect(calls).toHaveLength(1);
  expect(lookups.get("npm:typescript")).toEqual({ latest: "7.0.2" });
  expect(
    JSON.parse(readFileSync(join(root, CACHE_FILE), "utf8")).entries["npm:typescript"].fetchedAt,
  ).toBe(NOW);
});

test("offline: a stale cache entry is used with its age, otherwise unknown", async () => {
  const { fetch } = fakeFetch("offline");
  const root = cachedRoot(50 * HOUR);
  const before = readFileSync(join(root, CACHE_FILE), "utf8");
  const items = [item("npm", "typescript"), item("pypi", "requests")];
  const { lookups, offline } = await lookupLatest(items, { root, fetch, now: () => NOW });
  expect(offline).toBe(true);
  expect(lookups.get("npm:typescript")).toEqual({
    latest: "7.0.1",
    fetchedAt: NOW - 50 * HOUR,
    stale: true,
  });
  expect(lookups.get("pypi:requests")).toEqual({
    latest: null,
    problem: "offline, never looked up",
  });
  expect(readFileSync(join(root, CACHE_FILE), "utf8")).toBe(before);
});

test("404 says not found and does not count as offline; other HTTP errors give the status", async () => {
  const { fetch } = fakeFetch();
  const root = project({});
  const res = await lookupLatest([item("npm", "no-such-package-bmx-zz")], {
    root,
    fetch,
    now: () => NOW,
  });
  expect(res.offline).toBe(false);
  expect(res.lookups.get("npm:no-such-package-bmx-zz")).toEqual({
    latest: null,
    problem: "not found on npm",
  });
  const failing: Fetch = async () => new Response("busy", { status: 503 });
  const res2 = await lookupLatest([item("crates", "serde")], {
    root,
    fetch: failing,
    now: () => NOW,
  });
  expect(res2.lookups.get("crates:serde")).toEqual({
    latest: null,
    problem: "crates.io answered HTTP 503",
  });
});

test("a corrupt cache file counts as empty and is rewritten", async () => {
  const root = project({ [CACHE_FILE]: "{ not json" });
  const { fetch, calls } = fakeFetch();
  const { lookups } = await lookupLatest([item("npm", "typescript")], {
    root,
    fetch,
    now: () => NOW,
  });
  expect(calls).toHaveLength(1);
  expect(lookups.get("npm:typescript")?.latest).toBe("7.0.2");
  expect(JSON.parse(readFileSync(join(root, CACHE_FILE), "utf8")).version).toBe(1);
});

test("a hanging registry times out and counts as offline", async () => {
  const hang: Fetch = (_url, init) =>
    new Promise((_resolve, reject) =>
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)),
    );
  const { offline, lookups } = await lookupLatest([item("npm", "typescript")], {
    root: project({}),
    fetch: hang,
    now: () => NOW,
    timeoutMs: 20,
  });
  expect(offline).toBe(true);
  expect(lookups.get("npm:typescript")?.problem).toBe("offline, never looked up");
});
