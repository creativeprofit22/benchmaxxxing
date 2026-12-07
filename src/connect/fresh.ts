// `bench fresh` connector: reads a project's manifests and lockfiles (never writes them) and asks registries for latest versions.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { parseRivals } from "../core/rivals.ts";
import { compareCore, minFromRange, parseVersion } from "../core/semver.ts";

export type FreshKind = "runtime" | "tool" | "dependency" | "rival";
export type FreshRegistry = "npm" | "node" | "crates" | "pypi";
export type FreshItem = {
  kind: FreshKind;
  registry: FreshRegistry;
  // Shown to the user; `pkg` is what the registry knows it as.
  name: string;
  pkg: string;
  pinned: string | null;
  // Where the pinned version came from, e.g. "bun.lock" or "bench.json".
  source: string;
  // Plain words such as "npm dev dependency" or "Node (engines.node minimum)".
  detail: string;
  // False when the version is the lowest a manifest range allows, not what a lockfile holds.
  locked: boolean;
  // Why this item can't be checked, when it can't.
  skip?: string;
};
export type ScanResult = { project: string; items: FreshItem[]; problems: string[] };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const readText = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};
const readJson = (path: string, trailingCommas = false): unknown => {
  const text = readText(path);
  if (text === null) return null;
  try {
    // bun.lock is JSON with trailing commas.
    return JSON.parse(trailingCommas ? text.replace(/,(\s*[}\]])/g, "$1") : text);
  } catch {
    return null;
  }
};
const readToml = (path: string): Record<string, unknown> | null => {
  const text = readText(path);
  if (text === null) return null;
  try {
    const parsed = Bun.TOML.parse(text);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
};
const readYaml = (path: string): Record<string, unknown> | null => {
  const text = readText(path);
  if (text === null) return null;
  try {
    const parsed = Bun.YAML.parse(text);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
};
const exact = (v: unknown): string | null =>
  typeof v === "string" && parseVersion(v) !== null ? v : null;

const NOT_REGISTRY =
  /^(workspace:|file:|link:|portal:|npm:|git[+:]|https?:|github:|\.{0,2}\/)|^[\w.-]+\/[\w.-]+/;
// A manifest range with no lockfile: its lowest allowed version, or why it can't be checked.
function fromRange(spec: string): { pinned: string | null; skip?: string } {
  if (NOT_REGISTRY.test(spec.trim()))
    return { pinned: null, skip: `not on the registry (${spec})` };
  const pinned = minFromRange(spec);
  return pinned
    ? { pinned }
    : { pinned: null, skip: `no version pinned (${JSON.stringify(spec)})` };
}

// --- npm / pnpm / bun ---

type NpmLock = { file: string; version: (name: string) => string | null };

function npmLock(dir: string): NpmLock | null {
  const bunLock = readJson(join(dir, "bun.lock"), true);
  if (isObject(bunLock) && isObject(bunLock.packages)) {
    const pkgs = bunLock.packages;
    return {
      file: "bun.lock",
      version: (name) => {
        const entry = pkgs[name];
        if (!Array.isArray(entry) || typeof entry[0] !== "string") return null;
        const id = entry[0];
        return exact(id.slice(id.lastIndexOf("@") + 1));
      },
    };
  }
  const pnpm = readYaml(join(dir, "pnpm-lock.yaml"));
  if (pnpm && isObject(pnpm.importers) && isObject(pnpm.importers["."])) {
    const root = pnpm.importers["."];
    return {
      file: "pnpm-lock.yaml",
      version: (name) => {
        for (const group of ["dependencies", "devDependencies", "optionalDependencies"]) {
          const deps = root[group];
          const entry = isObject(deps) ? deps[name] : undefined;
          // v6+ writes { specifier, version }; the version may carry a "(peer@x)" suffix.
          if (isObject(entry) && typeof entry.version === "string") {
            return exact(entry.version.split("(")[0]!);
          }
        }
        return null;
      },
    };
  }
  const npm = readJson(join(dir, "package-lock.json"));
  if (isObject(npm)) {
    const packages = isObject(npm.packages) ? npm.packages : {};
    const legacy = isObject(npm.dependencies) ? npm.dependencies : {};
    return {
      file: "package-lock.json",
      version: (name) => {
        const entry = packages[`node_modules/${name}`] ?? legacy[name];
        return isObject(entry) ? exact(entry.version) : null;
      },
    };
  }
  return null;
}

function scanNode(dir: string, items: FreshItem[], bunVersion: string | undefined): void {
  const pkg = readJson(join(dir, "package.json"));
  const nvm = [".nvmrc", ".node-version"]
    .map((file) => ({ file, text: readText(join(dir, file))?.trim() ?? null }))
    .find((f) => f.text !== null);
  if (!isObject(pkg)) {
    if (nvm?.text && parseVersion(nvm.text)) {
      items.push(node(nvm.text, nvm.file, `Node (${nvm.file})`));
    }
    return;
  }
  const engines = isObject(pkg.engines) ? pkg.engines : {};
  const manager = typeof pkg.packageManager === "string" ? pkg.packageManager : null;
  const managerName = manager?.split("@")[0] ?? null;
  const has = (file: string) => existsSync(join(dir, file));
  const usesBun =
    managerName === "bun" || has("bun.lock") || has("bun.lockb") || typeof engines.bun === "string";
  const usesNode =
    typeof engines.node === "string" ||
    nvm !== undefined ||
    has("package-lock.json") ||
    has("pnpm-lock.yaml");

  if (manager && managerName) {
    // Strip a "+sha512.…" integrity suffix.
    const pinned = exact(manager.slice(managerName.length + 1).split("+")[0]!);
    const known = managerName === "bun" || managerName === "npm" || managerName === "pnpm";
    items.push({
      kind: managerName === "bun" ? "runtime" : "tool",
      registry: "npm",
      name: managerName === "bun" ? "Bun" : managerName,
      pkg: managerName,
      pinned: known ? pinned : null,
      source: "package.json",
      detail: managerName === "bun" ? "runtime, packageManager" : "package manager",
      locked: true,
      skip: known
        ? pinned
          ? undefined
          : `no exact version (${manager})`
        : `${managerName} is not checked`,
    });
  }
  if (typeof engines.bun === "string") {
    const r = fromRange(engines.bun);
    items.push({
      kind: "runtime",
      registry: "npm",
      name: "Bun",
      pkg: "bun",
      ...r,
      source: "package.json",
      detail: "runtime, engines.bun minimum",
      locked: false,
    });
  }
  if (usesBun && bunVersion) {
    items.push({
      kind: "runtime",
      registry: "npm",
      name: "Bun",
      pkg: "bun",
      pinned: bunVersion,
      source: "installed",
      detail: "runtime on this machine",
      locked: true,
    });
  }
  if (usesNode) {
    if (typeof engines.node === "string") {
      const r = fromRange(engines.node);
      items.push({
        ...node(r.pinned, "package.json", "Node (engines.node minimum)"),
        skip: r.skip,
        locked: false,
      });
    }
    if (nvm?.text) {
      const ok = parseVersion(nvm.text.replace(/^v/, "")) !== null;
      items.push({
        ...node(ok ? nvm.text.replace(/^v/, "") : null, nvm.file, `Node (${nvm.file})`),
        skip: ok ? undefined : `not a version number (${nvm.text})`,
      });
    }
  }

  const lock = npmLock(dir);
  const groups: [string, string][] = [
    ["dependencies", "npm dependency"],
    ["devDependencies", "npm dev dependency"],
    ["optionalDependencies", "npm optional dependency"],
  ];
  const seen = new Set<string>();
  for (const [group, detail] of groups) {
    const deps = pkg[group];
    if (!isObject(deps)) continue;
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec !== "string" || seen.has(name)) continue;
      seen.add(name);
      const base = {
        kind: "dependency" as const,
        registry: "npm" as const,
        name,
        pkg: name,
        detail,
      };
      if (NOT_REGISTRY.test(spec.trim())) {
        items.push({
          ...base,
          pinned: null,
          source: "package.json",
          locked: false,
          skip: `not on the registry (${spec})`,
        });
        continue;
      }
      const locked = lock?.version(name) ?? null;
      if (lock && locked) {
        items.push({ ...base, pinned: locked, source: lock.file, locked: true });
      } else {
        items.push({ ...base, ...fromRange(spec), source: "package.json", locked: false });
      }
    }
  }
}

function node(pinned: string | null, source: string, detail: string): FreshItem {
  return {
    kind: "runtime",
    registry: "node",
    name: "Node",
    pkg: "node",
    pinned,
    source,
    detail,
    locked: true,
  };
}

// --- Cargo ---

function scanCargo(dir: string, items: FreshItem[]): void {
  const manifest = readToml(join(dir, "Cargo.toml"));
  if (!manifest) return;
  const lockVersions = new Map<string, string>();
  const lock = readToml(join(dir, "Cargo.lock"));
  if (lock && Array.isArray(lock.package)) {
    for (const p of lock.package) {
      if (!isObject(p) || typeof p.name !== "string") continue;
      if (typeof p.source !== "string" || !p.source.startsWith("registry+")) continue;
      const v = exact(p.version);
      const prev = lockVersions.get(p.name);
      if (v && (!prev || compareCore(parseVersion(v)!, parseVersion(prev)!) > 0))
        lockVersions.set(p.name, v);
    }
  }
  const tables: [unknown, string][] = [];
  const add = (owner: unknown) => {
    if (!isObject(owner)) return;
    tables.push([owner.dependencies, "Cargo dependency"]);
    tables.push([owner["dev-dependencies"], "Cargo dev dependency"]);
    tables.push([owner["build-dependencies"], "Cargo build dependency"]);
  };
  add(manifest);
  if (isObject(manifest.target)) for (const t of Object.values(manifest.target)) add(t);
  if (isObject(manifest.workspace))
    tables.push([manifest.workspace.dependencies, "Cargo workspace dependency"]);

  const seen = new Set<string>();
  for (const [table, detail] of tables) {
    if (!isObject(table)) continue;
    for (const [key, spec] of Object.entries(table)) {
      const crate = isObject(spec) && typeof spec.package === "string" ? spec.package : key;
      if (seen.has(crate)) continue;
      // `workspace = true` takes its version from [workspace.dependencies], scanned on its own.
      if (isObject(spec) && spec.workspace === true) continue;
      seen.add(crate);
      const base = {
        kind: "dependency" as const,
        registry: "crates" as const,
        name: key,
        pkg: crate,
        detail,
      };
      if (isObject(spec) && (spec.path !== undefined || spec.git !== undefined)) {
        const where =
          spec.path !== undefined ? `path ${String(spec.path)}` : `git ${String(spec.git)}`;
        items.push({
          ...base,
          pinned: null,
          source: "Cargo.toml",
          locked: false,
          skip: `not on the registry (${where})`,
        });
        continue;
      }
      const locked = lockVersions.get(crate);
      if (locked) {
        items.push({ ...base, pinned: locked, source: "Cargo.lock", locked: true });
        continue;
      }
      const range =
        typeof spec === "string"
          ? spec
          : isObject(spec) && typeof spec.version === "string"
            ? spec.version
            : "";
      items.push({ ...base, ...fromRange(range), source: "Cargo.toml", locked: false });
    }
  }
}

// --- Python ---

export const normalisePython = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, "-");

// PEP 508: "name[extra] (>=1.0) ; marker" → name and the version part; null for URL requirements.
function pep508(req: string): { name: string; spec: string } | null {
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]]*\])?\s*([^;]*)/.exec(req);
  if (!m) return null;
  const spec = m[3]!.trim().replace(/^\(|\)$/g, "");
  if (spec.startsWith("@")) return null;
  return { name: normalisePython(m[1]!), spec };
}

function scanPython(dir: string, items: FreshItem[]): void {
  const deps: { name: string; spec: string; detail: string; source: string }[] = [];
  const pyproject = readToml(join(dir, "pyproject.toml"));
  const reqText = readText(join(dir, "requirements.txt"));
  const reqPins = new Map<string, string>();
  const reqDeps: { name: string; spec: string }[] = [];
  for (const line of reqText?.split(/\r?\n/) ?? []) {
    const clean = line.replace(/\s+#.*$|^#.*$/, "").trim();
    if (clean === "" || clean.startsWith("-")) continue;
    const r = pep508(clean);
    if (!r) continue;
    reqDeps.push(r);
    const pin = /^===?\s*([^,\s]+)$/.exec(r.spec);
    if (pin && exact(pin[1])) reqPins.set(r.name, pin[1]!);
  }

  if (pyproject) {
    const project = isObject(pyproject.project) ? pyproject.project : {};
    const addList = (list: unknown, detail: string) => {
      if (!Array.isArray(list)) return;
      for (const req of list) {
        const r = typeof req === "string" ? pep508(req) : null;
        if (r) deps.push({ ...r, detail, source: "pyproject.toml" });
      }
    };
    addList(project.dependencies, "Python dependency");
    if (isObject(project["optional-dependencies"])) {
      for (const list of Object.values(project["optional-dependencies"]))
        addList(list, "Python optional dependency");
    }
    if (isObject(pyproject["dependency-groups"])) {
      for (const list of Object.values(pyproject["dependency-groups"]))
        addList(list, "Python dev dependency");
    }
  } else {
    for (const r of reqDeps)
      deps.push({ ...r, detail: "Python dependency", source: "requirements.txt" });
  }
  if (deps.length === 0) return;

  const uvVersions = new Map<string, string>();
  const uv = readToml(join(dir, "uv.lock"));
  if (uv && Array.isArray(uv.package)) {
    for (const p of uv.package) {
      if (!isObject(p) || typeof p.name !== "string") continue;
      if (!isObject(p.source) || typeof p.source.registry !== "string") continue;
      const v = exact(p.version);
      if (v) uvVersions.set(normalisePython(p.name), v);
    }
  }
  const seen = new Set<string>();
  for (const d of deps) {
    if (seen.has(d.name)) continue;
    seen.add(d.name);
    const base = {
      kind: "dependency" as const,
      registry: "pypi" as const,
      name: d.name,
      pkg: d.name,
      detail: d.detail,
    };
    const fromUv = uvVersions.get(d.name);
    const fromReq = reqPins.get(d.name);
    if (fromUv) items.push({ ...base, pinned: fromUv, source: "uv.lock", locked: true });
    else if (fromReq)
      items.push({ ...base, pinned: fromReq, source: "requirements.txt", locked: true });
    else {
      const pinned = d.spec === "" ? null : minFromRange(d.spec);
      items.push({
        ...base,
        pinned,
        source: d.source,
        locked: false,
        skip: pinned ? undefined : "no version pinned",
      });
    }
  }
}

// --- Benchmark configs ---

const SKIP_JSON = /^(package\.json|package-lock\.json|tsconfig.*\.json)$/;

function configFiles(dir: string): string[] {
  const out: string[] = [];
  for (const sub of ["", "bench", "benchmarks"]) {
    let names: string[];
    try {
      names = readdirSync(join(dir, sub));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (name.endsWith(".json") && !(sub === "" && SKIP_JSON.test(name)))
        out.push(join(dir, sub, name));
    }
  }
  return out;
}

function scanRivals(
  project: string,
  files: string[],
  explicit: boolean,
  items: FreshItem[],
  problems: string[],
): void {
  for (const file of files) {
    const shown = relative(project, file).replaceAll("\\", "/") || basename(file);
    const raw = readJson(file);
    if (!isObject(raw)) {
      if (explicit) problems.push(`${shown}: expected a JSON object (benchmark config)`);
      continue;
    }
    if (raw.rivals === undefined) continue;
    const { rivals, errors } = parseRivals(raw.rivals);
    for (const e of errors) problems.push(`${shown}: ${e}`);
    for (const r of rivals) {
      items.push({
        kind: "rival",
        registry: r.registry,
        name: r.name,
        pkg: r.registry === "pypi" ? normalisePython(r.package) : r.package,
        pinned: r.pinned,
        source: shown,
        detail: `rival on ${r.registry}`,
        locked: true,
      });
    }
  }
}

export type ScanOptions = { bunVersion?: string };

// `path` is a project folder, or one benchmark config whose folder is the project.
export function scanProject(path: string, opts: ScanOptions = {}): ScanResult {
  const isFile = statSync(path).isFile();
  const project = isFile ? dirname(path) : path;
  const items: FreshItem[] = [];
  const problems: string[] = [];
  scanNode(project, items, opts.bunVersion);
  scanCargo(project, items);
  scanPython(project, items);
  scanRivals(project, isFile ? [path] : configFiles(project), isFile, items, problems);
  return { project, items, problems };
}

// --- Registry lookups ---

export const CACHE_FILE = ".gg/fresh-cache.json";
export const CACHE_HOURS = 24;
const MAX_PARALLEL = 6;
export const REGISTRY_NAMES: Record<FreshRegistry, string> = {
  npm: "npm",
  node: "nodejs.org",
  crates: "crates.io",
  pypi: "PyPI",
};

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type Lookup = {
  latest: string | null;
  // Why `latest` is missing: not found, offline with nothing cached, an HTTP error.
  problem?: string;
  // Set when the answer came from the cache; `stale` when it is older than 24 hours (used offline).
  fetchedAt?: number;
  stale?: boolean;
};
export type LookupResult = { lookups: Map<string, Lookup>; offline: boolean };
export type LookupOptions = { root: string; fetch?: Fetch; now?: () => number; timeoutMs?: number };
type CacheEntry = { latest: string; fetchedAt: number };

export const lookupKey = (item: Pick<FreshItem, "registry" | "pkg">): string =>
  item.registry === "node" ? "node:lts" : `${item.registry}:${item.pkg}`;

function readCache(root: string): Record<string, CacheEntry> {
  const raw = readJson(join(root, CACHE_FILE));
  if (!isObject(raw) || raw.version !== 1 || !isObject(raw.entries)) return {};
  const out: Record<string, CacheEntry> = {};
  for (const [key, e] of Object.entries(raw.entries)) {
    if (isObject(e) && typeof e.latest === "string" && typeof e.fetchedAt === "number") {
      out[key] = { latest: e.latest, fetchedAt: e.fetchedAt };
    }
  }
  return out;
}

function writeCache(root: string, entries: Record<string, CacheEntry>): void {
  const file = join(root, CACHE_FILE);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
  renameSync(temp, file);
}

function registryUrl(key: string): { url: string; headers: Record<string, string> } {
  const [registry, ...rest] = key.split(":");
  const name = rest.join(":");
  switch (registry as FreshRegistry) {
    case "node":
      return { url: "https://nodejs.org/dist/index.json", headers: {} };
    case "npm":
      // The abbreviated document is much smaller and still carries dist-tags.
      return {
        url: `https://registry.npmjs.org/${name.replace("/", "%2f")}`,
        headers: { Accept: "application/vnd.npm.install-v1+json" },
      };
    case "crates":
      // crates.io refuses requests without a User-Agent.
      return {
        url: `https://crates.io/api/v1/crates/${encodeURIComponent(name)}`,
        headers: { "User-Agent": "benchmaxxxing bench fresh" },
      };
    case "pypi":
      return { url: `https://pypi.org/pypi/${encodeURIComponent(name)}/json`, headers: {} };
  }
}

const stable = (v: unknown): string | null => {
  const text = typeof v === "string" ? v.replace(/^v/, "") : null;
  const parsed = text ? parseVersion(text) : null;
  return parsed && parsed.pre === "" ? text : null;
};

// The latest stable version from a registry answer, or null when it has none.
export function latestFrom(registry: FreshRegistry, body: unknown): string | null {
  switch (registry) {
    case "node": {
      if (!Array.isArray(body)) return null;
      let best: string | null = null;
      for (const e of body) {
        if (!isObject(e) || e.lts === false || e.lts === undefined) continue;
        const v = stable(e.version);
        if (v && (!best || compareCore(parseVersion(v)!, parseVersion(best)!) > 0)) best = v;
      }
      return best;
    }
    case "npm":
      return isObject(body) && isObject(body["dist-tags"])
        ? stable(body["dist-tags"].latest)
        : null;
    case "crates":
      return isObject(body) && isObject(body.crate) ? stable(body.crate.max_stable_version) : null;
    case "pypi":
      return isObject(body) && isObject(body.info) ? stable(body.info.version) : null;
  }
}

type Fetched = { latest: string } | { problem: string } | { offline: true };

async function fetchLatest(key: string, doFetch: Fetch, timeoutMs: number): Promise<Fetched> {
  const registry = key.split(":")[0] as FreshRegistry;
  const where = REGISTRY_NAMES[registry];
  const { url, headers } = registryUrl(key);
  let res: Response;
  try {
    res = await doFetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return { offline: true };
  }
  if (res.status === 404) return { problem: `not found on ${where}` };
  if (!res.ok) return { problem: `${where} answered HTTP ${res.status}` };
  let body: unknown;
  try {
    body = await res.json();
  } catch (e) {
    // A timeout while reading the body means the network, not the registry, failed.
    const name = (e as { name?: string }).name;
    if (name === "TimeoutError" || name === "AbortError") return { offline: true };
    return { problem: `${where} sent an answer that is not JSON` };
  }
  const latest = latestFrom(registry, body);
  return latest ? { latest } : { problem: `${where} lists no stable release` };
}

// One request per distinct registry and package, 6 at a time, answered from a 24-hour cache when possible.
export async function lookupLatest(
  items: readonly FreshItem[],
  opts: LookupOptions,
): Promise<LookupResult> {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const cache = readCache(opts.root);
  const keys = [...new Set(items.filter((i) => !i.skip && i.pinned).map(lookupKey))];
  const lookups = new Map<string, Lookup>();
  let offline = false;
  let wrote = false;

  const fromCache = (key: string, stale: boolean): Lookup => {
    const hit = cache[key];
    return hit
      ? { latest: hit.latest, fetchedAt: hit.fetchedAt, stale }
      : { latest: null, problem: "offline, never looked up" };
  };
  const resolveKey = async (key: string) => {
    const hit = cache[key];
    if (hit && now() - hit.fetchedAt < CACHE_HOURS * 3_600_000 && hit.fetchedAt <= now()) {
      lookups.set(key, { latest: hit.latest, fetchedAt: hit.fetchedAt, stale: false });
      return;
    }
    if (offline) {
      lookups.set(key, fromCache(key, true));
      return;
    }
    const got = await fetchLatest(key, doFetch, timeoutMs);
    if ("offline" in got) {
      offline = true;
      lookups.set(key, fromCache(key, true));
    } else if ("problem" in got) {
      lookups.set(key, { latest: null, problem: got.problem });
    } else {
      cache[key] = { latest: got.latest, fetchedAt: now() };
      wrote = true;
      lookups.set(key, { latest: got.latest });
    }
  };

  let next = 0;
  const worker = async () => {
    while (next < keys.length) await resolveKey(keys[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, keys.length) }, worker));
  if (wrote) writeCache(opts.root, cache);
  return { lookups, offline };
}
