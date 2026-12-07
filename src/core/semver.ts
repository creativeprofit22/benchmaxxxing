// Pure version parsing and comparison for `bench fresh`; pre-release tags never decide a comparison.
export type Version = { major: number; minor: number; patch: number; pre: string };
export type Behind = "major" | "minor" | "patch" | "current" | "ahead" | "unknown";

const VERSION =
  /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.\d+)*(?:[-.]?([0-9A-Za-z][0-9A-Za-z.-]*))?(?:\+[0-9A-Za-z.-]*)?$/;

export function parseVersion(text: string): Version | null {
  const m = VERSION.exec(text.trim());
  if (!m) return null;
  const nums = [m[1], m[2], m[3]].map((n) => (n === undefined ? 0 : Number(n)));
  if (!nums.every(Number.isSafeInteger)) return null;
  const suffix = m[4] ?? "";
  // Python post-releases ("2.0.post1") are not pre-releases.
  const pre = /^post\d*$/i.test(suffix) ? "" : suffix;
  return { major: nums[0]!, minor: nums[1]!, patch: nums[2]!, pre };
}

const NOT_A_VERSION =
  /^(\*|latest|x|workspace:|file:|link:|portal:|npm:|git[+:]|https?:|github:|[\w.-]+\/[\w.-]+$)/i;

// The lowest version a range allows, as text: "^1.2.3" → "1.2.3", ">=22" → "22", "bun@1.4.5" → "1.4.5".
export function minFromRange(text: string): string | null {
  let t = text.trim();
  if (t === "" || NOT_A_VERSION.test(t)) return null;
  const at = t.lastIndexOf("@");
  if (at > 0) t = t.slice(at + 1);
  t = t.split("||")[0]!;
  const clause = /(===|==|~=|!=|<=|>=|<|>|=|\^|~)?\s*v?(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)/g;
  for (const m of t.matchAll(clause)) {
    // Upper limits and exclusions say nothing about the lowest allowed version.
    if (m[1] === "<" || m[1] === "<=" || m[1] === "!=") continue;
    return parseVersion(m[2]!) ? m[2]! : null;
  }
  return null;
}

// Compares only major.minor.patch: negative when a < b.
export function compareCore(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

export function classify(pinned: Version | null, latest: Version | null): Behind {
  if (!pinned || !latest) return "unknown";
  const order = compareCore(pinned, latest);
  if (order === 0) return "current";
  if (order > 0) return "ahead";
  if (pinned.major !== latest.major) return "major";
  // In 0.x a minor bump may break things, as semver allows.
  if (pinned.minor !== latest.minor) return pinned.major === 0 ? "major" : "minor";
  return "patch";
}
