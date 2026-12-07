// `bench fresh [path]`: reports what is behind its latest release. Reads only; upgrading stays the owner's call.
import {
  type Fetch,
  type FreshItem,
  type Lookup,
  lookupKey,
  lookupLatest,
  scanProject,
} from "../connect/fresh.ts";
import { classify, parseVersion } from "../core/semver.ts";

export type ExecuteFreshOptions = {
  // The project folder or benchmark config to check.
  path: string;
  // Shown in the report instead of the full path.
  label?: string;
  // Folder whose .gg/ holds the lookup cache.
  root: string;
  fetch?: Fetch;
  now?: () => number;
  bunVersion?: string;
};

const RISK: Record<FreshItem["kind"], string> = {
  dependency: "big jump: expect breaking changes; read its release notes before upgrading",
  tool: "a new major tool version can change behaviour for every project on this machine",
  runtime: "a new major runtime can change behaviour for every project on this machine",
  rival: "benchmarking against an old rival can show a win that isn't real",
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function where(item: FreshItem): string {
  const parts = [item.detail, item.source];
  if (!item.locked && item.pinned) parts.push("range, not locked");
  return `(${parts.join(", ")})`;
}

export async function executeFresh(opts: ExecuteFreshOptions): Promise<string> {
  const now = opts.now ?? Date.now;
  const scan = scanProject(opts.path, { bunVersion: opts.bunVersion });
  const { lookups, offline } = await lookupLatest(scan.items, {
    root: opts.root,
    fetch: opts.fetch,
    now,
  });

  const major: string[] = [];
  const behind: string[] = [];
  const current: string[] = [];
  const unknown: string[] = [];
  let oldestStale: number | null = null;
  for (const item of scan.items) {
    const lookup: Lookup | undefined = lookups.get(lookupKey(item));
    if (item.skip || !item.pinned || !lookup) {
      unknown.push(`${item.name}: ${item.skip ?? "no version pinned"} ${where(item)}`);
      continue;
    }
    if (!lookup.latest) {
      unknown.push(`${item.name} ${item.pinned}: ${lookup.problem ?? "unknown"} ${where(item)}`);
      continue;
    }
    if (lookup.stale && lookup.fetchedAt !== undefined) {
      oldestStale = Math.min(oldestStale ?? lookup.fetchedAt, lookup.fetchedAt);
    }
    const status = classify(parseVersion(item.pinned), parseVersion(lookup.latest));
    const line = `${item.name} ${item.pinned} → ${lookup.latest} ${where(item)}`;
    if (status === "major") major.push(`${line}\n    Risk: ${RISK[item.kind]}.`);
    else if (status === "minor" || status === "patch") behind.push(line);
    else if (status === "current") current.push(`${item.name} ${item.pinned} ${where(item)}`);
    else if (status === "ahead") {
      current.push(
        `${item.name} ${item.pinned}, newer than latest ${lookup.latest} ${where(item)}`,
      );
    } else unknown.push(`${item.name} ${item.pinned}: not a version number ${where(item)}`);
  }

  const label = opts.label ?? opts.path;
  const out: string[] = [];
  if (scan.items.length === 0) {
    out.push(
      `${label}: nothing to check. No package.json, Cargo.toml, pyproject.toml, requirements.txt or benchmark config with rivals found.`,
    );
  } else {
    out.push(
      `${label}: ${major.length} major behind, ${behind.length} minor or patch behind, ${current.length} current, ${unknown.length} could not check.`,
    );
  }
  if (offline) {
    out.push(
      oldestStale === null
        ? "Offline: no cached results to show for what could not be looked up."
        : `Offline: showing cached results from ${plural(Math.max(0, Math.floor((now() - oldestStale) / 3_600_000)), "hour")} ago.`,
    );
  }
  const group = (title: string, lines: string[]) => {
    if (lines.length === 0) return;
    out.push("", `${title}:`, ...lines.map((l) => `  ${l}`));
  };
  group("Major behind", major);
  group("Minor or patch behind", behind);
  group("Current", current);
  group("Could not check", unknown);
  if (scan.problems.length > 0) {
    out.push(
      "",
      "Config problems (those rivals were skipped):",
      ...scan.problems.map((p) => `  - ${p}`),
    );
  }
  out.push("", "Nothing was changed; upgrading is your call.");
  return out.join("\n");
}
