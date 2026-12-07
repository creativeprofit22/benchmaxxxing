// Criteria profiles: a shared baseline plus a project's own criteria, each one a card you can read.

export type Priority = "must" | "should" | "nice";
export const PRIORITIES: readonly Priority[] = ["must", "should", "nice"];
export type Group = "quality" | "architecture" | "agent-native" | "project";
export const GROUPS: readonly Group[] = ["quality", "architecture", "agent-native", "project"];
export type SourceKind = "rival" | "own-best" | "standard";
export const SOURCE_KINDS: readonly SourceKind[] = ["rival", "own-best", "standard"];

// config: a `bench run` config, relative to the profile file; command: anything else that measures it.
export type Check = { config: string } | { command: string };
export type TargetSource = { kind: SourceKind; name: string };
// A value entered by hand; history lines win over it when a config check has been run.
export type Current = { value: string | number; measuredAt?: string };
export type LooksLike = { rust: string; typescript: string; python: string };

export type Criterion = {
  id: string;
  what: string;
  // Missing only while needsReason is true: a drafted entry nobody has explained yet.
  why?: string;
  priority: Priority;
  group: Group;
  check?: Check;
  target?: string;
  targetSource?: TargetSource;
  current?: Current;
  how?: string;
  looksLike?: LooksLike;
  applies: boolean;
  reason?: string;
  note?: string;
  needsReason?: boolean;
};

// What a project may change on a baseline criterion.
export type Override = Partial<
  Pick<
    Criterion,
    | "check"
    | "target"
    | "targetSource"
    | "priority"
    | "why"
    | "current"
    | "applies"
    | "reason"
    | "note"
    | "needsReason"
  >
>;

export type Profile = {
  agentNative: boolean;
  baseline: Record<string, Override>;
  criteria: Criterion[];
};

export type Flag = "needs reason" | "wish" | "unsourced target";

const PROFILE_FIELDS = ["agentNative", "baseline", "criteria"];
const OVERRIDE_FIELDS = [
  "check",
  "target",
  "targetSource",
  "priority",
  "why",
  "current",
  "applies",
  "reason",
  "note",
  "needsReason",
];
const CRITERION_FIELDS = [
  "id",
  "what",
  "why",
  "priority",
  "group",
  "check",
  "target",
  "targetSource",
  "current",
  "how",
  "looksLike",
  "applies",
  "reason",
  "note",
  "needsReason",
];
const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const show = (v: unknown): string => (v === undefined ? "nothing" : JSON.stringify(v));
const quoted = (list: readonly string[]) => list.map((x) => `"${x}"`).join(", ");

type Errors = string[];
const bad = (errors: Errors, field: string, expected: string, got: unknown) =>
  errors.push(`${field}: expected ${expected}, got ${show(got)}`);
const unknownKeys = (
  errors: Errors,
  obj: Record<string, unknown>,
  known: string[],
  prefix: string,
) => {
  for (const key of Object.keys(obj)) {
    if (!known.includes(key)) {
      errors.push(`${prefix}${key}: unknown field, expected one of ${known.join(", ")}`);
    }
  }
};

function parseCheck(errors: Errors, f: string, v: unknown): Check | undefined {
  const expected = 'an object like {"config": "bench/speed.json"} or {"command": "bench fresh"}';
  if (!isObject(v) || Object.keys(v).length !== 1) return void bad(errors, f, expected, v);
  if ("config" in v) {
    if (isText(v.config)) return { config: v.config };
    return void bad(errors, `${f}.config`, "a path to a bench run config", v.config);
  }
  if ("command" in v) {
    if (isText(v.command)) return { command: v.command };
    return void bad(errors, `${f}.command`, "a non-empty command", v.command);
  }
  return void bad(errors, f, expected, v);
}

function parseSource(errors: Errors, f: string, v: unknown): TargetSource | undefined {
  if (!isObject(v)) {
    return void bad(errors, f, 'an object like {"kind": "rival", "name": "esbuild 0.25"}', v);
  }
  unknownKeys(errors, v, ["kind", "name"], `${f}.`);
  const before = errors.length;
  if (!SOURCE_KINDS.includes(v.kind as SourceKind)) {
    bad(errors, `${f}.kind`, quoted(SOURCE_KINDS), v.kind);
  }
  if (!isText(v.name)) bad(errors, `${f}.name`, "a non-empty string naming the source", v.name);
  return errors.length === before
    ? { kind: v.kind as SourceKind, name: v.name as string }
    : undefined;
}

function parseCurrent(errors: Errors, f: string, v: unknown): Current | undefined {
  if (!isObject(v)) {
    return void bad(errors, f, 'an object like {"value": "120 ms", "measuredAt": "2026-12-01"}', v);
  }
  unknownKeys(errors, v, ["value", "measuredAt"], `${f}.`);
  const before = errors.length;
  const value = v.value;
  if (!isText(value) && !(typeof value === "number" && Number.isFinite(value))) {
    bad(errors, `${f}.value`, "a number or non-empty string", value);
  }
  if (v.measuredAt !== undefined && !isText(v.measuredAt)) {
    bad(errors, `${f}.measuredAt`, 'a date like "2026-12-01"', v.measuredAt);
  }
  if (errors.length !== before) return undefined;
  const current: Current = { value: value as string | number };
  if (v.measuredAt !== undefined) current.measuredAt = v.measuredAt as string;
  return current;
}

function parseLooksLike(errors: Errors, f: string, v: unknown): LooksLike | undefined {
  const keys = ["rust", "typescript", "python"];
  if (!isObject(v)) return void bad(errors, f, '{"rust", "typescript", "python"} texts', v);
  unknownKeys(errors, v, keys, `${f}.`);
  const before = errors.length;
  for (const k of keys) if (!isText(v[k])) bad(errors, `${f}.${k}`, "a non-empty string", v[k]);
  if (errors.length !== before) return undefined;
  return { rust: v.rust as string, typescript: v.typescript as string, python: v.python as string };
}

// Fields shared by overrides and full criteria; writes only the ones present and valid.
function parseShared(errors: Errors, f: string, raw: Record<string, unknown>): Override {
  const out: Override = {};
  if (raw.why !== undefined) {
    if (isText(raw.why)) out.why = raw.why;
    else bad(errors, `${f}.why`, "a non-empty string", raw.why);
  }
  if (raw.priority !== undefined) {
    if (PRIORITIES.includes(raw.priority as Priority)) out.priority = raw.priority as Priority;
    else bad(errors, `${f}.priority`, quoted(PRIORITIES), raw.priority);
  }
  if (raw.check !== undefined) out.check = parseCheck(errors, `${f}.check`, raw.check);
  if (raw.target !== undefined) {
    if (isText(raw.target)) out.target = raw.target;
    else bad(errors, `${f}.target`, "a non-empty string", raw.target);
  }
  if (raw.targetSource !== undefined) {
    out.targetSource = parseSource(errors, `${f}.targetSource`, raw.targetSource);
  }
  if (raw.current !== undefined) out.current = parseCurrent(errors, `${f}.current`, raw.current);
  if (raw.applies !== undefined) {
    if (typeof raw.applies === "boolean") out.applies = raw.applies;
    else bad(errors, `${f}.applies`, "true or false", raw.applies);
  }
  if (raw.reason !== undefined) {
    if (isText(raw.reason)) out.reason = raw.reason;
    else bad(errors, `${f}.reason`, "a non-empty string", raw.reason);
  }
  if (raw.note !== undefined) {
    if (isText(raw.note)) out.note = raw.note;
    else bad(errors, `${f}.note`, "a non-empty string", raw.note);
  }
  if (raw.needsReason !== undefined) {
    if (typeof raw.needsReason === "boolean") out.needsReason = raw.needsReason;
    else bad(errors, `${f}.needsReason`, "true or false", raw.needsReason);
  }
  if (out.applies === false && out.reason === undefined && raw.reason === undefined) {
    errors.push(`${f}.reason: required when applies is false; say why it does not apply`);
  }
  for (const k of Object.keys(out) as (keyof Override)[]) if (out[k] === undefined) delete out[k];
  return out;
}

function parseCriterion(errors: Errors, f: string, raw: unknown): Criterion | undefined {
  if (!isObject(raw)) {
    return void bad(errors, f, 'an object like {"id", "what", "why", "priority"}', raw);
  }
  unknownKeys(errors, raw, CRITERION_FIELDS, `${f}.`);
  const before = errors.length;
  if (!isText(raw.id) || !ID.test(raw.id)) {
    bad(errors, `${f}.id`, 'a kebab-case id like "cold-start"', raw.id);
  }
  if (!isText(raw.what)) bad(errors, `${f}.what`, "a non-empty string", raw.what);
  if (raw.why === undefined && raw.needsReason !== true)
    bad(errors, `${f}.why`, "a non-empty string", raw.why);
  if (raw.priority === undefined) bad(errors, `${f}.priority`, quoted(PRIORITIES), raw.priority);
  const shared = parseShared(errors, f, raw);
  let group: Group = "project";
  if (raw.group !== undefined) {
    if (GROUPS.includes(raw.group as Group)) group = raw.group as Group;
    else bad(errors, `${f}.group`, quoted(GROUPS), raw.group);
  }
  for (const k of ["how"] as const) {
    if (raw[k] !== undefined && !isText(raw[k]))
      bad(errors, `${f}.${k}`, "a non-empty string", raw[k]);
  }
  const looksLike =
    raw.looksLike === undefined
      ? undefined
      : parseLooksLike(errors, `${f}.looksLike`, raw.looksLike);
  if (errors.length !== before) return undefined;
  const c: Criterion = {
    id: raw.id as string,
    what: raw.what as string,
    priority: shared.priority!,
    group,
    applies: shared.applies ?? true,
  };
  if (shared.why) c.why = shared.why;
  if (shared.check) c.check = shared.check;
  if (shared.target) c.target = shared.target;
  if (shared.targetSource) c.targetSource = shared.targetSource;
  if (shared.current) c.current = shared.current;
  if (raw.how !== undefined) c.how = raw.how as string;
  if (looksLike) c.looksLike = looksLike;
  if (shared.reason) c.reason = shared.reason;
  if (shared.note) c.note = shared.note;
  if (shared.needsReason !== undefined) c.needsReason = shared.needsReason;
  return c;
}

// baselineIds: every baseline id; agentNativeIds: the ones only used when agentNative is true.
export function parseProfile(
  raw: unknown,
  baselineIds: readonly string[],
  agentNativeIds: readonly string[] = [],
): { profile: Profile; errors: string[] } {
  const errors: string[] = [];
  const profile: Profile = { agentNative: false, baseline: {}, criteria: [] };
  if (!isObject(raw)) {
    bad(errors, "profile", 'a JSON object like {"baseline": {}, "criteria": []}', raw);
    return { profile, errors };
  }
  unknownKeys(errors, raw, PROFILE_FIELDS, "");
  if (raw.agentNative !== undefined) {
    if (typeof raw.agentNative === "boolean") profile.agentNative = raw.agentNative;
    else bad(errors, "agentNative", "true or false", raw.agentNative);
  }
  if (raw.baseline !== undefined) {
    if (!isObject(raw.baseline)) {
      bad(
        errors,
        "baseline",
        'an object of overrides keyed by baseline id, like {"speed": {}}',
        raw.baseline,
      );
    } else {
      for (const [id, o] of Object.entries(raw.baseline)) {
        const f = `baseline.${id}`;
        if (!baselineIds.includes(id)) {
          errors.push(`${f}: not a baseline criterion; add it under "criteria" instead`);
          continue;
        }
        if (agentNativeIds.includes(id) && raw.agentNative !== true) {
          errors.push(`${f}: agent-native criteria are off; set "agentNative": true to use it`);
          continue;
        }
        if (!isObject(o)) {
          bad(errors, f, 'an object of changes like {"priority": "must"}', o);
          continue;
        }
        unknownKeys(errors, o, OVERRIDE_FIELDS, `${f}.`);
        profile.baseline[id] = parseShared(errors, f, o);
      }
    }
  }
  if (raw.criteria !== undefined) {
    if (!Array.isArray(raw.criteria)) {
      bad(errors, "criteria", "a list of criteria", raw.criteria);
    } else {
      const seen = new Set<string>();
      raw.criteria.forEach((r: unknown, i) => {
        const c = parseCriterion(errors, `criteria[${i}]`, r);
        if (!c) return;
        if (baselineIds.includes(c.id)) {
          errors.push(
            `criteria[${i}].id: "${c.id}" is a baseline criterion; change it under "baseline" instead`,
          );
        } else if (seen.has(c.id)) {
          errors.push(`criteria[${i}].id: "${c.id}" is used twice`);
        } else {
          seen.add(c.id);
          profile.criteria.push(c);
        }
      });
    }
  }
  return { profile, errors };
}

// Baseline in its order with overrides applied, agent-native ones only when switched on, then the project's own.
export function buildCriteria(baseline: readonly Criterion[], profile: Profile): Criterion[] {
  const out: Criterion[] = [];
  for (const c of baseline) {
    if (c.group === "agent-native" && !profile.agentNative) continue;
    const merged: Criterion = { ...c, ...profile.baseline[c.id] };
    if (merged.applies) delete merged.reason;
    out.push(merged);
  }
  return [...out, ...profile.criteria];
}

export function flagsFor(c: Criterion): Flag[] {
  if (!c.applies) return [];
  const flags: Flag[] = [];
  if (c.needsReason) flags.push("needs reason");
  if (c.check === undefined) flags.push("wish");
  if (c.target !== undefined && c.targetSource === undefined) flags.push("unsourced target");
  return flags;
}
