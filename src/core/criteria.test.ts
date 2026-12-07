import { expect, test } from "bun:test";
import { AGENT_NATIVE_CRITERIA, ALL_BASELINE, BASELINE_CRITERIA } from "./baseline-criteria.ts";
import { buildCriteria, flagsFor, parseProfile, type Criterion } from "./criteria.ts";

const IDS = ALL_BASELINE.map((c) => c.id);
const AGENT_IDS = AGENT_NATIVE_CRITERIA.map((c) => c.id);
const parse = (raw: unknown) => parseProfile(raw, IDS, AGENT_IDS);

const own = {
  id: "cold-start",
  what: "Time to first output",
  why: "People notice it",
  priority: "must",
};

test("an empty profile is valid and keeps the baseline without agent-native criteria", () => {
  const { profile, errors } = parse({});
  expect(errors).toEqual([]);
  const ids = buildCriteria(ALL_BASELINE, profile).map((c) => c.id);
  expect(ids).toEqual(BASELINE_CRITERIA.map((c) => c.id));
  for (const id of AGENT_IDS) expect(ids).not.toContain(id);
});

test("agentNative: true adds the agent-native group", () => {
  const { profile } = parse({ agentNative: true });
  const ids = buildCriteria(ALL_BASELINE, profile).map((c) => c.id);
  expect(ids).toEqual(
    expect.arrayContaining(["agent-actions", "replayable-history", "gated-agent-changes"]),
  );
});

test("overrides merge into the baseline and project criteria follow it", () => {
  const { profile, errors } = parse({
    baseline: {
      speed: { priority: "should", check: { config: "bench/speed.json" } },
      portability: { applies: false, reason: "Windows only" },
    },
    criteria: [own],
  });
  expect(errors).toEqual([]);
  const all = buildCriteria(ALL_BASELINE, profile);
  const speed = all.find((c) => c.id === "speed")!;
  expect(speed.priority).toBe("should");
  expect(speed.check).toEqual({ config: "bench/speed.json" });
  expect(speed.what).toBe(BASELINE_CRITERIA.find((c) => c.id === "speed")!.what);
  expect(all.find((c) => c.id === "portability")).toMatchObject({
    applies: false,
    reason: "Windows only",
  });
  expect(all.at(-1)).toMatchObject({ ...own, group: "project", applies: true });
});

test("validation names each bad field", () => {
  const { errors } = parse({
    extra: 1,
    agentNative: "yes",
    baseline: {
      nope: {},
      "agent-actions": {},
      speed: { priority: "urgent", colour: "red", check: { script: "x" } },
      footprint: { applies: false },
    },
    criteria: [
      { ...own, id: "Cold Start" },
      { ...own, id: "speed" },
      own,
      own,
      { id: "x", what: "w", why: "y", priority: "must", targetSource: { kind: "guess", name: "" } },
      { id: "y", what: "w", why: "y", priority: "nice", current: { value: null } },
      { id: "z", what: "w", priority: "nice", looksLike: { rust: "r" } },
    ],
  });
  expect(errors).toEqual([
    "extra: unknown field, expected one of agentNative, baseline, criteria",
    'agentNative: expected true or false, got "yes"',
    'baseline.nope: not a baseline criterion; add it under "criteria" instead',
    'baseline.agent-actions: agent-native criteria are off; set "agentNative": true to use it',
    "baseline.speed.colour: unknown field, expected one of check, target, targetSource, priority, why, current, applies, reason, note, needsReason",
    'baseline.speed.priority: expected "must", "should", "nice", got "urgent"',
    'baseline.speed.check: expected an object like {"config": "bench/speed.json"} or {"command": "bench fresh"}, got {"script":"x"}',
    "baseline.footprint.reason: required when applies is false; say why it does not apply",
    'criteria[0].id: expected a kebab-case id like "cold-start", got "Cold Start"',
    'criteria[1].id: "speed" is a baseline criterion; change it under "baseline" instead',
    'criteria[3].id: "cold-start" is used twice',
    'criteria[4].targetSource.kind: expected "rival", "own-best", "standard", got "guess"',
    'criteria[4].targetSource.name: expected a non-empty string naming the source, got ""',
    "criteria[5].current.value: expected a number or non-empty string, got null",
    "criteria[6].why: expected a non-empty string, got nothing",
    "criteria[6].looksLike.typescript: expected a non-empty string, got nothing",
    "criteria[6].looksLike.python: expected a non-empty string, got nothing",
  ]);
});

test("a profile that is not an object is an error", () => {
  expect(parse([]).errors).toEqual([
    'profile: expected a JSON object like {"baseline": {}, "criteria": []}, got []',
  ]);
});

test("flags: no check is a wish, a target without a source is unsourced", () => {
  const base: Criterion = {
    id: "a",
    what: "w",
    why: "y",
    priority: "must",
    group: "project",
    applies: true,
  };
  expect(flagsFor(base)).toEqual(["wish"]);
  expect(flagsFor({ ...base, check: { command: "bench fresh" } })).toEqual([]);
  expect(flagsFor({ ...base, check: { config: "x.json" }, target: "under 16 ms" })).toEqual([
    "unsourced target",
  ]);
  expect(
    flagsFor({
      ...base,
      target: "under 16 ms",
      targetSource: { kind: "standard", name: "one 60 Hz frame" },
    }),
  ).toEqual(["wish"]);
  expect(flagsFor({ ...base, applies: false, reason: "n/a" })).toEqual([]);
});

test("the baseline covers ISO/IEC 25010, architecture and up-to-date, with no event-triggered work", () => {
  const ids = BASELINE_CRITERIA.map((c) => c.id);
  for (const id of [
    "correctness",
    "speed",
    "resource-use",
    "reliability",
    "security",
    "maintainability",
    "compatibility",
    "usability",
    "portability",
    "footprint",
    "error-quality",
    "up-to-date",
    "one-way-layers",
    "contract-layer",
    "versioned-files",
    "affected-tests",
    "edit-to-test-time",
    "licence-allowlist",
  ]) {
    expect(ids).toContain(id);
  }
  expect(new Set(IDS).size).toBe(IDS.length);
  expect(IDS.some((id) => id.includes("event"))).toBe(false);
  for (const c of BASELINE_CRITERIA.filter((c) => c.group === "architecture")) {
    expect(Object.keys(c.looksLike ?? {})).toEqual(["rust", "typescript", "python"]);
  }
  for (const c of ALL_BASELINE) {
    if (c.target !== undefined) expect(c.targetSource).toBeDefined();
    expect(c.applies).toBe(true);
  }
  expect(BASELINE_CRITERIA.find((c) => c.id === "up-to-date")!.check).toEqual({
    command: "bench fresh",
  });
  expect(AGENT_NATIVE_CRITERIA.every((c) => c.group === "agent-native")).toBe(true);
});

test("needsReason lets a drafted criterion skip why, and flags it until removed", () => {
  const { profile, errors } = parse({
    baseline: { speed: { needsReason: true, note: "docs/PERF.md has timings" } },
    criteria: [{ id: "script-lint", what: "Lint", priority: "should", needsReason: true }],
  });
  expect(errors).toEqual([]);
  const all = buildCriteria(ALL_BASELINE, profile);
  const speed = all.find((c) => c.id === "speed")!;
  expect(speed.note).toBe("docs/PERF.md has timings");
  expect(flagsFor(speed)[0]).toBe("needs reason");
  const lint = all.at(-1)!;
  expect(lint.why).toBeUndefined();
  expect(flagsFor(lint)).toEqual(["needs reason", "wish"]);
  const done = parse({ criteria: [{ ...own, needsReason: false, check: { command: "x" } }] });
  expect(done.errors).toEqual([]);
  expect(flagsFor(buildCriteria([], done.profile)[0]!)).toEqual([]);
  expect(
    parse({
      baseline: { speed: { needsReason: "yes", note: "" } },
      criteria: [{ id: "a", what: "w", priority: "nice", needsReason: false }],
    }).errors,
  ).toEqual([
    'baseline.speed.note: expected a non-empty string, got ""',
    'baseline.speed.needsReason: expected true or false, got "yes"',
    "criteria[0].why: expected a non-empty string, got nothing",
  ]);
});
