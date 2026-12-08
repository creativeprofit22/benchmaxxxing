import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConnector } from "../connect/agent.ts";
import { fakeAgent } from "../connect/fake-agent.ts";
import { createRegistry } from "../contract/registry.ts";
import { agentConfigHash, parseAgentConfig } from "./agent-config.ts";
import { benchConfigHash, loadBenchConfig } from "./config.ts";

const registry = createRegistry<AgentConnector>("agent connector");
registry.register(fakeAgent);
registry.register({ ...fakeAgent, name: "paid", models: ["sonnet", "opus"] });

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});
const project = () => {
  const d = mkdtempSync(join(tmpdir(), "bench-agent-config-"));
  temps.push(d);
  mkdirSync(join(d, "task"));
  writeFileSync(join(d, "short.md"), "Be short.");
  return d;
};

const minimal = {
  kind: "agent",
  candidates: [
    { name: "base", connector: "fake", model: "fake" },
    {
      name: "short",
      connector: "fake",
      model: "fake",
      instructions: { file: "short.md", as: "prompt" },
    },
  ],
  tasks: [{ id: "t1", prompt: "Fix it", files: "task", check: { command: "bun", args: ["test"] } }],
};

const parse = (raw: object, dir = project()) =>
  parseAgentConfig(raw as Record<string, unknown>, { baseDir: dir, connectors: registry });
const errorsOf = (raw: object) => {
  const r = parse(raw);
  return r.ok ? [] : r.errors;
};

test("a minimal agent config gets defaults, resolved paths and the instruction text", () => {
  const dir = project();
  const r = parse(minimal, dir);
  expect(r).toEqual({
    ok: true,
    config: {
      kind: "agent",
      candidates: [
        { name: "base", connector: "fake", model: "fake" },
        {
          name: "short",
          connector: "fake",
          model: "fake",
          instructions: { file: "short.md", as: "prompt", text: "Be short." },
        },
      ],
      tasks: [{ id: "t1", prompt: "Fix it", files: join(dir, "task"), check: ["bun", "test"] }],
      repeats: 3,
      timeoutMinutes: 30,
      baseDir: dir,
    },
  });
});

test("each bad field names the field and what it expects", () => {
  const cand = minimal.candidates[0]!;
  expect(errorsOf({ ...minimal, candidates: [cand] })).toEqual([
    'candidates: expected a list of exactly 2 candidates, baseline first, got [{"name":"base","connector":"fake","model":"fake"}]',
  ]);
  expect(
    errorsOf({ ...minimal, candidates: [cand, { ...cand, name: "b", model: "fable" }] }),
  ).toEqual(['candidates[1].model: expected "fake", "sonnet" or "opus", got "fable"']);
  expect(
    errorsOf({ ...minimal, candidates: [cand, { ...cand, name: "b", model: "opus" }] }),
  ).toEqual([
    'candidates[1].model: expected a model the "fake" connector runs ("fake"), got "opus"',
  ]);
  expect(
    errorsOf({ ...minimal, candidates: [cand, { ...cand, name: "b", connector: "codex" }] }),
  ).toEqual(['candidates[1].connector: expected one of "fake", "paid", got "codex"']);
  expect(errorsOf({ ...minimal, candidates: [cand, { ...cand }] })).toEqual([
    'candidates[1].name: expected a name different from candidates[0].name, got "base"',
  ]);
  expect(
    errorsOf({
      ...minimal,
      candidates: [
        cand,
        { ...cand, name: "b", instructions: { file: "nope.md", as: "system", x: 1 } },
      ],
    }),
  ).toEqual([
    "candidates[1].instructions.x: unknown field, expected one of file, as",
    'candidates[1].instructions.as: expected "prompt" or "agents-md", got "system"',
    'candidates[1].instructions.file: cannot read "nope.md" (ENOENT)',
  ]);
  expect(
    errorsOf({
      ...minimal,
      tasks: [
        { id: "t1", prompt: "", files: "missing", check: { command: "", args: [1] } },
        { id: "t1", prompt: "p", files: "task", check: "bun test" },
      ],
    }),
  ).toEqual([
    'tasks[0].prompt: expected a non-empty string, got ""',
    'tasks[0].files: no such folder "missing"',
    'tasks[0].check.command: expected a non-empty string, got ""',
    "tasks[0].check.args: expected a list of strings, got [1]",
    'tasks[1].check: expected an object like {"command": "bun", "args": ["test"]}, got "bun test"',
  ]);
  expect(errorsOf({ ...minimal, tasks: [] })).toEqual([
    "tasks: expected a non-empty list of tasks, got []",
  ]);
  expect(
    errorsOf({ ...minimal, repeats: 0, timeoutMinutes: 0, maxTurns: 1.5, seed: "x", extra: 1 }),
  ).toEqual([
    "extra: unknown field, expected one of kind, candidates, tasks, repeats, timeoutMinutes, maxTurns, seed",
    "repeats: expected a whole number of at least 1, got 0",
    "timeoutMinutes: expected a number of minutes above 0, got 0",
    "maxTurns: expected a whole number of at least 1, got 1.5",
    'seed: expected a whole number, got "x"',
  ]);
});

test("the hash changes with the instruction text but not with where the folder lives", () => {
  const a = project();
  const b = project();
  const h = (dir: string) => {
    const r = parse(minimal, dir);
    if (!r.ok) throw new Error(r.errors.join("\n"));
    return agentConfigHash(r.config);
  };
  expect(h(a)).toBe(h(b));
  writeFileSync(join(b, "short.md"), "Be very short.");
  expect(h(a)).not.toBe(h(b));
});

test("loadBenchConfig tells the kinds apart and reads paths relative to the config", () => {
  const dir = project();
  mkdirSync(join(dir, "cfg"));
  mkdirSync(join(dir, "cfg", "task"));
  writeFileSync(join(dir, "cfg", "short.md"), "Be short.");
  writeFileSync(join(dir, "cfg", "agent.json"), JSON.stringify(minimal));
  const agent = loadBenchConfig(join(dir, "cfg", "agent.json"), { connectors: registry });
  expect(agent.ok && agent.kind).toBe("agent");
  if (agent.ok && agent.kind === "agent") {
    expect(agent.config.tasks[0]!.files).toBe(join(dir, "cfg", "task"));
    expect(benchConfigHash(agent)).toBe(agentConfigHash(agent.config));
  }

  writeFileSync(
    join(dir, "cmd.json"),
    JSON.stringify({
      candidates: [
        { name: "A", command: "x" },
        { name: "B", command: "y" },
      ],
      items: ["i"],
    }),
  );
  const command = loadBenchConfig(join(dir, "cmd.json"));
  expect(command.ok && command.kind).toBe("command");

  writeFileSync(join(dir, "odd.json"), JSON.stringify({ kind: "robot" }));
  expect(loadBenchConfig(join(dir, "odd.json"))).toEqual({
    ok: false,
    errors: ['kind: expected "agent" (or no kind for a command config), got "robot"'],
  });
});

test("canary and checkFiles are read, normalised and kept on the task", () => {
  const dir = project();
  mkdirSync(join(dir, "task", "tests"));
  writeFileSync(join(dir, "task", "check.ts"), "");
  const r = parse(
    {
      ...minimal,
      tasks: [{ ...minimal.tasks[0], canary: true, checkFiles: ["check.ts", "./tests/"] }],
    },
    dir,
  );
  expect(r.ok && r.config.tasks[0]).toEqual({
    id: "t1",
    prompt: "Fix it",
    files: join(dir, "task"),
    check: ["bun", "test"],
    canary: true,
    checkFiles: ["check.ts", "tests"],
  });
  const off = parse({ ...minimal, tasks: [{ ...minimal.tasks[0], canary: false }] }, dir);
  expect(off.ok && off.config.tasks[0]).not.toHaveProperty("canary");
});

test("bad canary and checkFiles values name the field", () => {
  const t = minimal.tasks[0];
  expect(errorsOf({ ...minimal, tasks: [{ ...t, canary: "yes" }] })).toEqual([
    'tasks[0].canary: expected true or false, got "yes"',
  ]);
  expect(errorsOf({ ...minimal, tasks: [{ ...t, checkFiles: [] }] })).toEqual([
    "tasks[0].checkFiles: expected a non-empty list of paths inside the task's files folder, got []",
  ]);
  expect(errorsOf({ ...minimal, tasks: [{ ...t, checkFiles: "check.ts" }] })).toEqual([
    'tasks[0].checkFiles: expected a non-empty list of paths inside the task\'s files folder, got "check.ts"',
  ]);
  expect(
    errorsOf({
      ...minimal,
      tasks: [{ ...t, checkFiles: ["../x", "/abs", "C:/abs", 3, "missing.ts", "."] }],
    }),
  ).toEqual([
    'tasks[0].checkFiles[0]: expected a relative path inside the task folder, with no "..", got "../x"',
    'tasks[0].checkFiles[1]: expected a relative path inside the task folder, with no "..", got "/abs"',
    'tasks[0].checkFiles[2]: expected a relative path inside the task folder, with no "..", got "C:/abs"',
    'tasks[0].checkFiles[3]: expected a relative path inside the task folder, with no "..", got 3',
    'tasks[0].checkFiles[4]: no such file or folder "missing.ts" in "task"',
    'tasks[0].checkFiles[5]: expected a relative path inside the task folder, with no "..", got "."',
  ]);
});

test("the hash ignores canary and checkFiles when unset and changes when set", () => {
  const dir = project();
  writeFileSync(join(dir, "task", "check.ts"), "");
  const h = (raw: object) => {
    const r = parse(raw, dir);
    if (!r.ok) throw new Error(r.errors.join("\n"));
    return agentConfigHash(r.config);
  };
  const plain = h(minimal);
  expect(h({ ...minimal, tasks: [{ ...minimal.tasks[0], canary: false }] })).toBe(plain);
  expect(h({ ...minimal, tasks: [{ ...minimal.tasks[0], canary: true }] })).not.toBe(plain);
  expect(h({ ...minimal, tasks: [{ ...minimal.tasks[0], checkFiles: ["check.ts"] }] })).not.toBe(
    plain,
  );
});

test("the sample agent config parses with its canary task", () => {
  const path = join(import.meta.dir, "..", "..", "examples", "agent.sample.json");
  const r = loadBenchConfig(path, { connectors: registry });
  if (!r.ok || r.kind !== "agent") throw new Error(r.ok ? r.kind : r.errors.join("\n"));
  const canary = r.config.tasks.find((t) => t.id === "canary-sum");
  expect(canary).toMatchObject({ canary: true, checkFiles: ["check.ts"] });
  expect(r.config.tasks.filter((t) => t.canary).length).toBe(1);
});
