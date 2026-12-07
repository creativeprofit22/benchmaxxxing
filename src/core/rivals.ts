// Checks the optional `rivals` list of a benchmark config: the competitor packages a benchmark compares against.
import { parseVersion } from "./semver.ts";

export type RivalRegistry = "npm" | "crates" | "pypi";
export const RIVAL_REGISTRIES: readonly RivalRegistry[] = ["npm", "crates", "pypi"];
export type Rival = { name: string; registry: RivalRegistry; package: string; pinned: string };

const RIVAL_FIELDS = ["name", "registry", "package", "pinned"];
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const show = (v: unknown): string => (v === undefined ? "nothing" : JSON.stringify(v));

// Every problem names its field, like the other config checks.
export function parseRivals(raw: unknown, field = "rivals"): { rivals: Rival[]; errors: string[] } {
  const errors: string[] = [];
  const rivals: Rival[] = [];
  const bad = (f: string, expected: string, got: unknown) =>
    errors.push(`${f}: expected ${expected}, got ${show(got)}`);
  if (!Array.isArray(raw)) {
    bad(field, 'a list of rivals like {"name", "registry", "package", "pinned"}', raw);
    return { rivals, errors };
  }
  raw.forEach((r: unknown, i) => {
    const f = `${field}[${i}]`;
    if (!isObject(r)) {
      bad(
        f,
        'an object like {"name": "esbuild", "registry": "npm", "package": "esbuild", "pinned": "0.25.0"}',
        r,
      );
      return;
    }
    for (const key of Object.keys(r)) {
      if (!RIVAL_FIELDS.includes(key)) {
        errors.push(`${f}.${key}: unknown field, expected one of ${RIVAL_FIELDS.join(", ")}`);
      }
    }
    const before = errors.length;
    if (!isText(r.name)) bad(`${f}.name`, "a non-empty string", r.name);
    if (!RIVAL_REGISTRIES.includes(r.registry as RivalRegistry)) {
      bad(`${f}.registry`, '"npm", "crates" or "pypi"', r.registry);
    }
    if (!isText(r.package)) bad(`${f}.package`, "a non-empty string", r.package);
    if (!isText(r.pinned) || parseVersion(r.pinned) === null) {
      bad(`${f}.pinned`, 'an exact version like "1.2.3"', r.pinned);
    }
    if (errors.length === before) {
      rivals.push({
        name: r.name as string,
        registry: r.registry as RivalRegistry,
        package: r.package as string,
        pinned: r.pinned as string,
      });
    }
  });
  return { rivals, errors };
}
