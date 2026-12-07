// Fails when any package in bun.lock has a licence outside the allowlist.
export const ALLOWED = new Set([
  "MIT",
  "Apache-2.0",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "BlueOak-1.0.0",
]);

export type LockPackage = { key: string; name: string; version: string; platformOnly: boolean };

// bun.lock is JSON with trailing commas.
export function parseLock(text: string): LockPackage[] {
  const lock = JSON.parse(text.replace(/,(\s*[}\]])/g, "$1")) as {
    packages?: Record<string, unknown[]>;
  };
  return Object.entries(lock.packages ?? {}).map(([key, entry]) => {
    const id = String(entry[0] ?? key);
    const at = id.lastIndexOf("@");
    const meta = entry.find(
      (part, i) => i > 0 && typeof part === "object" && part !== null && !Array.isArray(part),
    ) as Record<string, unknown> | undefined;
    return {
      key,
      name: at > 0 ? id.slice(0, at) : id,
      version: at > 0 ? id.slice(at + 1) : "",
      platformOnly: meta !== undefined && ("os" in meta || "cpu" in meta),
    };
  });
}

// "a/@s/b" (b nested under a) -> node_modules/a/node_modules/@s/b
export function installPath(key: string): string {
  const parts = key.split("/");
  const names: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    names.push(part.startsWith("@") && i + 1 < parts.length ? `${part}/${parts[++i]}` : part);
  }
  return names.map((n) => `node_modules/${n}`).join("/");
}

// A stale node_modules would otherwise report the licence of a version the lock no longer pins.
export function versionProblem(
  pkg: Pick<LockPackage, "name" | "version">,
  manifest: Record<string, unknown>,
): string | undefined {
  if (manifest.version === pkg.version) return undefined;
  const installed = typeof manifest.version === "string" ? manifest.version : "unknown version";
  return `${pkg.name}: installed ${installed} but bun.lock pins ${pkg.version}, run bun install`;
}

export function licenceOf(pkg: Record<string, unknown>): string | undefined {
  const { license, licenses } = pkg;
  if (typeof license === "string" && license.trim()) return license.trim();
  if (
    license &&
    typeof license === "object" &&
    typeof (license as { type?: unknown }).type === "string"
  ) {
    return (license as { type: string }).type;
  }
  if (Array.isArray(licenses)) {
    const types = licenses
      .map((l) => (typeof l === "string" ? l : (l as { type?: unknown })?.type))
      .filter((t): t is string => typeof t === "string");
    if (types.length === 1) return types[0];
    if (types.length > 1) return `(${types.join(" OR ")})`;
  }
  return undefined;
}

// SPDX expression: OR passes if either side is allowed, AND needs both; WITH exceptions are not allowed.
export function isAllowed(expr: string): boolean {
  const tokens = expr.replace(/[()]/g, " $& ").trim().split(/\s+/).filter(Boolean);
  let pos = 0;
  let ok = true;
  const peek = () => tokens[pos]?.toUpperCase();
  const atom = (): boolean => {
    const tok = tokens[pos++];
    if (tok === undefined || tok === ")") {
      ok = false;
      return false;
    }
    if (tok === "(") {
      const value = or();
      if (tokens[pos++] !== ")") ok = false;
      return value;
    }
    if (peek() === "WITH") {
      pos += 2;
      return false;
    }
    return ALLOWED.has(tok);
  };
  const and = (): boolean => {
    let value = atom();
    while (peek() === "AND") {
      pos++;
      value = atom() && value;
    }
    return value;
  };
  const or = (): boolean => {
    let value = and();
    while (peek() === "OR") {
      pos++;
      value = and() || value;
    }
    return value;
  };
  const result = or();
  return ok && pos === tokens.length && result;
}

if (import.meta.main) {
  const packages = parseLock(await Bun.file("bun.lock").text());
  const problems: string[] = [];
  let checked = 0;
  let skipped = 0;
  for (const pkg of packages) {
    const manifest = Bun.file(`${installPath(pkg.key)}/package.json`);
    if (!(await manifest.exists())) {
      // Builds for other platforms are never installed here, so their licence can't be read.
      if (pkg.platformOnly) skipped++;
      else problems.push(`${pkg.name}: not installed, run bun install`);
      continue;
    }
    const json = (await manifest.json()) as Record<string, unknown>;
    const mismatch = versionProblem(pkg, json);
    if (mismatch) {
      problems.push(mismatch);
      continue;
    }
    checked++;
    const licence = licenceOf(json);
    if (licence === undefined) problems.push(`${pkg.name}: no licence`);
    else if (!isAllowed(licence)) problems.push(`${pkg.name}: licence ${licence} is not allowed`);
  }
  for (const p of problems) console.error(p);
  console.log(
    `${checked} package licence(s) checked, ${skipped} other-platform build(s) skipped, ${problems.length} problem(s)`,
  );
  process.exit(problems.length ? 1 : 0);
}
