// Criteria most software should weigh. The quality group follows the ISO/IEC 25010 product quality list, in our own words.
// Targets appear only where a named standard backs them; projects add their own from a rival or their own best.
import type { Criterion } from "./criteria.ts";

const quality = (c: Omit<Criterion, "group" | "applies">): Criterion => ({
  ...c,
  group: "quality",
  applies: true,
});
const architecture = (c: Omit<Criterion, "group" | "applies">): Criterion => ({
  ...c,
  group: "architecture",
  applies: true,
});
const agentNative = (c: Omit<Criterion, "group" | "applies">): Criterion => ({
  ...c,
  group: "agent-native",
  applies: true,
});

export const BASELINE_CRITERIA: readonly Criterion[] = [
  quality({
    id: "correctness",
    what: "It gives the right answer for the inputs people actually use.",
    why: "A fast or pretty tool that is wrong is worse than none: people act on its output.",
    priority: "must",
    how: "Tests that compare output with known-good answers, including edge cases and real samples.",
  }),
  quality({
    id: "speed",
    what: "How long its main job takes, from start to a usable result.",
    why: "Slow tools get used less and break people's flow; speed is often why someone picks one tool over another.",
    priority: "must",
    how: "A bench run config that times the main job against a baseline or a rival.",
  }),
  quality({
    id: "resource-use",
    what: "How much memory and CPU it needs to do its job.",
    why: "Heavy tools crowd out everything else on the machine and cost more to run on servers.",
    priority: "should",
    how: 'A bench run config with metric "peakMemoryBytes" or "cpuMs".',
  }),
  quality({
    id: "reliability",
    what: "It keeps working: it does not crash, hang or lose work, and it recovers when something fails.",
    why: "One lost piece of work costs more trust than many small wins earn.",
    priority: "must",
    how: "Repeat runs and failure tests (killed process, full disk, bad network) and count the failures.",
  }),
  quality({
    id: "security",
    what: "It only does what its user allowed, keeps secrets secret, and has no known holes in its dependencies.",
    why: "A security hole hurts people who never chose to take that risk.",
    priority: "must",
    how: "A dependency vulnerability audit plus tests that untrusted input cannot run code or read private data.",
    target: "No dependency with a known vulnerability",
    targetSource: {
      kind: "standard",
      name: "OWASP Top 10, A06: vulnerable and outdated components",
    },
  }),
  quality({
    id: "maintainability",
    what: "Someone new can find, change and test a part without breaking the rest.",
    why: "Most of a project's life is changes; code that is hard to change slows every later feature.",
    priority: "should",
    how: "The architecture group below: layer checks, affected-only tests and the edit-to-test time.",
  }),
  quality({
    id: "compatibility",
    what: "It works alongside the files, formats and tools people already use.",
    why: "A tool that forces people to change everything around it rarely gets adopted.",
    priority: "should",
    how: "Tests that read and write the common formats and run with the common neighbouring tools.",
  }),
  quality({
    id: "usability",
    what: "People can learn it, use it without mistakes and understand what it tells them.",
    why: "Features nobody can find or understand might as well not exist.",
    priority: "should",
    how: "Watch a new user do the main task; time how long the tool takes to respond to each action.",
    target: "Feedback within 100 ms of an action",
    targetSource: { kind: "standard", name: "Nielsen's 0.1 second response-time limit" },
  }),
  quality({
    id: "portability",
    what: "It installs and runs the same way on every system it claims to support.",
    why: "A tool that only works on its author's machine fails everyone else.",
    priority: "should",
    how: "Run the test suite on each supported operating system and runtime version.",
  }),
  quality({
    id: "footprint",
    what: "How much it adds to disk and downloads: install size, number of dependencies, binary size.",
    why: "Every extra dependency is more to download, audit and keep up to date.",
    priority: "nice",
    how: "Measure the installed size and count direct and indirect dependencies.",
  }),
  quality({
    id: "error-quality",
    what: "When something goes wrong, the message says what happened, where, and what to do next.",
    why: "A clear error turns an hour of guessing into a one-minute fix.",
    priority: "should",
    how: "Tests that trigger each known failure and check the message names the cause and the fix.",
  }),
  quality({
    id: "up-to-date",
    what: "The runtime, dependencies and rivals it is compared with are on their latest releases.",
    why: "Old versions miss fixes and speed-ups, and a win against an old rival is not a real win.",
    priority: "should",
    check: { command: "bench fresh" },
    how: "bench fresh lists the runtime, package manager, dependencies and rivals that are behind.",
    target:
      "Runtime on its latest release (current LTS for Node), no dependency a major version behind, rivals on their latest release",
    targetSource: { kind: "standard", name: "latest release / Node LTS" },
  }),
  architecture({
    id: "one-way-layers",
    what: "The code is split into layers that only depend downwards, and a check fails when one reaches up.",
    why: "One-way layers let you change or test a layer without dragging the whole program along.",
    priority: "should",
    how: "A check in the test or lint run that fails on any import from a higher layer.",
    looksLike: {
      rust: "One crate per layer in a workspace; Cargo only lets a crate use what it lists, so the graph is the check.",
      typescript: "One package per layer, or folders with a script that fails on upward imports.",
      python: "One package per layer, with an import-linter contract run in CI.",
    },
  }),
  architecture({
    id: "contract-layer",
    what: "Shared types and interfaces live in one small layer, with fakes that tests can use instead of the real thing.",
    why: "Fakes make most tests fast and repeatable, and the contract shows exactly what each part promises.",
    priority: "should",
    how: "Count tests that run on fakes only; check the contract layer does no input or output.",
    looksLike: {
      rust: "A contract crate of traits and plain structs, plus fake implementations behind a test feature.",
      typescript: "A contract package or folder of types and fakes that imports nothing else.",
      python: "A contract package of Protocols and dataclasses, plus fake classes for tests.",
    },
  }),
  architecture({
    id: "versioned-files",
    what: "Every file it saves says what kind it is and which schema version, and old versions can still be read.",
    why: "Without a version stamp, the first format change makes old saved data unreadable.",
    priority: "should",
    how: "Tests that read each older schema version and upgrade it to the current one.",
    looksLike: {
      rust: "A serde struct with kind and schema fields, plus upgrade functions per version.",
      typescript: "A {kind, schema, data} wrapper with one upgrade function per old schema.",
      python: "A dataclass or pydantic model with kind and schema fields, plus upgrade functions.",
    },
  }),
  architecture({
    id: "affected-tests",
    what: "A change runs only the tests it could affect, split into a fast group and a real group (processes, network).",
    why: "Running everything on every change makes people stop running tests.",
    priority: "should",
    how: "A script that maps changed files to their tests and layers, with fast and real groups.",
    looksLike: {
      rust: "cargo test -p for changed crates and their dependants; real tests behind #[ignore] or a feature.",
      typescript:
        "A script mapping changed files to packages or folders; real tests named *.real.test.ts.",
      python: "pytest on changed packages and their dependants; real tests behind a marker.",
    },
  }),
  architecture({
    id: "edit-to-test-time",
    what: "How long from saving a change to seeing its test result.",
    why: "A short loop keeps people, and agents, testing as they go instead of guessing.",
    priority: "should",
    how: "Time a one-line change through the affected-only tests, several times, and keep the middle value.",
    looksLike: {
      rust: "Time cargo test -p on the changed crate after an incremental build.",
      typescript: "Time the affected-tests script after a one-line change.",
      python: "Time pytest on the changed package after a one-line change.",
    },
  }),
  architecture({
    id: "licence-allowlist",
    what: "Every dependency's licence is on a list the project has agreed to, and a check fails on any other.",
    why: "One dependency with the wrong licence can stop you shipping or force you to open your code.",
    priority: "should",
    how: "A check that reads every dependency's licence and fails on any not on the allowlist.",
    looksLike: {
      rust: "cargo-deny with a licences allowlist.",
      typescript: "A script reading each installed package's licence field against the allowlist.",
      python: "pip-licenses with an allow-only list.",
    },
  }),
];

// Only used when a profile sets "agentNative": true.
export const AGENT_NATIVE_CRITERIA: readonly Criterion[] = [
  agentNative({
    id: "agent-actions",
    what: "The share of things a user can do that an agent can also do through a command or API.",
    why: "Every action an agent cannot call is one a person has to do by hand.",
    priority: "should",
    how: "List the user actions and count those with a matching command or API call.",
  }),
  agentNative({
    id: "replayable-history",
    what: "Every change is recorded so it can be replayed, inspected or undone later.",
    why: "When an agent makes a change, you need to see what it did and roll it back.",
    priority: "should",
    how: "Tests that replay the recorded history and get the same state back.",
  }),
  agentNative({
    id: "gated-agent-changes",
    what: "Changes made by an agent pass through a gate enforced in code, not just a rule in a prompt.",
    why: "Prompts can be ignored; a code gate cannot.",
    priority: "should",
    how: "Tests that an agent's change without approval is refused.",
  }),
];

export const ALL_BASELINE: readonly Criterion[] = [...BASELINE_CRITERIA, ...AGENT_NATIVE_CRITERIA];
