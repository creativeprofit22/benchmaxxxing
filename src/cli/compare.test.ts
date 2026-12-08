import { expect, test } from "bun:test";
import type { RunSlotOptions, SlotResult } from "../run/command.ts";
import type { LoadSource } from "../run/load.ts";
import { compare, commandFor, relativeGain } from "./compare.ts";
import type { Config } from "./config.ts";

type SlotCall = Omit<RunSlotOptions, "runId" | "root">;

const idle: LoadSource = { snapshot: () => ({ busyMs: 0, totalMs: 0 }) };
const noSleep = async () => {};

const config = (over: Partial<Config> = {}): Config => ({
  candidates: [
    { name: "old", command: "old", args: ["--item", "{item}"] },
    { name: "new", command: "new", args: [] },
  ],
  items: ["a", "b"],
  metric: "wallMs",
  direction: "lower",
  minEffect: 0.02,
  maxRuns: 200,
  alpha: 0.05,
  timeoutFactor: 5,
  aaRepeats: 0,
  sampleIntervalMs: 50,
  ...over,
});

// Deterministic fake: each command's time comes from `times`, plus a small repeating wobble.
function fakeRunner(
  times: Record<string, (n: number) => number>,
  exitCodes: Record<string, number> = {},
  extra: Record<string, (n: number) => Partial<SlotResult>> = {},
) {
  const calls: SlotCall[] = [];
  const runSlot = async (opts: SlotCall): Promise<SlotResult> => {
    const n = calls.length;
    calls.push(opts);
    const cmd = opts.cmd[0]!;
    return {
      wallMs: times[cmd]!(n),
      exitCode: exitCodes[cmd] ?? 0,
      timedOut: false,
      signal: null,
      peakMemoryBytes: 1000,
      cpuMs: 10,
      cpuScope: "tree",
      stdoutPath: `/runs/${opts.slot}/stdout.txt`,
      stderrPath: `/runs/${opts.slot}/stderr.txt`,
      ...extra[cmd]?.(n),
    };
  };
  return { calls, runSlot };
}

const wobble = (n: number) => (n * 7) % 5;

test("a clearly faster candidate wins with an interval that reads as a percentage", async () => {
  const { calls, runSlot } = fakeRunner({
    old: (n) => 100 + wobble(n),
    new: (n) => 80 + wobble(n),
  });
  const o = await compare({ config: config(), seed: 1, runSlot, load: idle, sleep: noSleep });
  expect(o.category).toBe("win");
  expect(o.interval!.lower).toBeGreaterThan(0.1);
  expect(o.interval!.upper).toBeLessThan(0.3);
  expect(o.runs.used).toBeGreaterThanOrEqual(10);
  expect(o.runs.used).toBeLessThan(200);
  expect(o.runs.redone).toBe(0);
  // Item reaches the command both ways.
  const old = calls.find((c) => c.cmd[0] === "old")!;
  expect(old.cmd).toEqual(["old", "--item", old.env!.BENCH_ITEM!]);
  expect(["a", "b"]).toContain(old.env!.BENCH_ITEM!);
});

test("a slower candidate is a loss, and higher-is-better flips it to a win", async () => {
  const times = { old: (n: number) => 100 + wobble(n), new: (n: number) => 130 + wobble(n) };
  const loss = await compare({
    config: config(),
    seed: 2,
    ...fakeRunner(times),
    load: idle,
    sleep: noSleep,
  });
  expect(loss.category).toBe("loss");
  const win = await compare({
    config: config({ direction: "higher" }),
    seed: 2,
    ...fakeRunner(times),
    load: idle,
    sleep: noSleep,
  });
  expect(win.category).toBe("win");
});

test("matching candidates end even", async () => {
  const same = (n: number) => 100 + (n % 2);
  const o = await compare({
    config: config({ minEffect: 0.05 }),
    seed: 3,
    ...fakeRunner({ old: same, new: same }),
    load: idle,
    sleep: noSleep,
  });
  expect(o.category).toBe("even");
  expect(o.minEffect).toBe(0.05);
});

test("a coin-flip difference stops at maxRuns without an answer", async () => {
  // B alternates 10% better and 10% worse, wider than minEffect.
  const o = await compare({
    config: config({ minEffect: 0.01, maxRuns: 20 }),
    seed: 4,
    ...fakeRunner({ old: () => 100, new: (n) => (Math.floor(n / 2) % 2 ? 90 : 110) }),
    load: idle,
    sleep: noSleep,
  });
  expect(o.category).toBe("max-reached");
  expect(o.runs).toMatchObject({ used: 20, max: 20 });
  expect(o.interval!.lower).toBeLessThan(0);
  expect(o.interval!.upper).toBeGreaterThan(0);
});

test("the A/A check runs only the baseline, then raises minEffect to its noise", async () => {
  const { calls, runSlot } = fakeRunner({
    old: (n) => 100 + wobble(n),
    new: (n) => 60 + wobble(n),
  });
  const o = await compare({
    config: config({ aaRepeats: 5, minEffect: 0 }),
    seed: 5,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  expect(o.category).toBe("win");
  const aa = calls.filter((c) => String(c.slot).startsWith("aa-"));
  // 1 warm-up + 5 repeats, 2 items, A on both sides.
  expect(aa.length).toBe(24);
  expect(new Set(aa.map((c) => c.cmd[0]))).toEqual(new Set(["old"]));
  expect(o.minEffect).toBeGreaterThan(0);
});

test("a machine that stays busy during the A/A check ends too noisy before comparing", async () => {
  let t = 0;
  const busy: LoadSource = { snapshot: () => ((t += 100), { busyMs: t, totalMs: t }) };
  const { calls, runSlot } = fakeRunner({ old: () => 100, new: () => 50 });
  const o = await compare({
    config: config({ aaRepeats: 2 }),
    seed: 6,
    runSlot,
    load: busy,
    sleep: noSleep,
  });
  expect(o.category).toBe("too-noisy");
  expect(o.runs.dropped).toBeGreaterThan(0);
  expect(o.runs.redone).toBeGreaterThan(0);
  expect(calls.every((c) => String(c.slot).startsWith("aa-"))).toBe(true);
});

test("runs taken while the machine was busy are re-done and counted", async () => {
  // The first two slots see a fully busy machine; after that it is idle.
  let calls = 0;
  const load: LoadSource = {
    snapshot: () => {
      calls++;
      return { busyMs: Math.min(calls, 6) * 100, totalMs: calls * 100 };
    },
  };
  const o = await compare({
    config: config(),
    seed: 7,
    ...fakeRunner({ old: (n) => 100 + wobble(n), new: (n) => 80 + wobble(n) }),
    load,
    sleep: noSleep,
  });
  expect(o.category).toBe("win");
  expect(o.runs.redone).toBe(2);
  expect(o.runs.dropped).toBe(0);
});

// Load that reads fully busy only across a run that called makeBusy(); idle otherwise.
function burstLoad() {
  let t = 0;
  let busy = 0;
  let pending = false;
  const load: LoadSource = {
    snapshot: () => {
      t += 100;
      if (pending) {
        busy += 100;
        pending = false;
      }
      return { busyMs: busy, totalMs: t };
    },
  };
  return { load, makeBusy: () => void (pending = true) };
}

for (const how of ["times out", "crashes"] as const) {
  for (const aaRepeats of [0, 2]) {
    test(`a run that ${how} on a busy machine is re-done, not a failure (A/A ${aaRepeats})`, async () => {
      const { load, makeBusy } = burstLoad();
      const inner = fakeRunner({ old: (n) => 100 + wobble(n), new: (n) => 80 + wobble(n) });
      let spoiled = 0;
      const spoil = aaRepeats > 0 ? "old" : "new";
      const runSlot = async (opts: SlotCall): Promise<SlotResult> => {
        const r = await inner.runSlot(opts);
        // The second run of the spoiled candidate is hit by a busy machine, once.
        if (opts.cmd[0] !== spoil || ++spoiled !== 2) return r;
        makeBusy();
        return how === "times out"
          ? { ...r, timedOut: true, exitCode: null, signal: "SIGKILL" }
          : { ...r, exitCode: 9 };
      };
      const o = await compare({
        config: config({ aaRepeats }),
        seed: 11,
        runSlot,
        load,
        sleep: noSleep,
      });
      expect(o.category).toBe("win");
      expect(o.failure).toBeUndefined();
      expect(o.runs.redone).toBeGreaterThanOrEqual(1);
    });
  }
}

test("pilot timeouts: the first run gets the ceiling, later runs the median times the factor", async () => {
  const { calls, runSlot } = fakeRunner({ old: () => 100, new: () => 50 });
  await compare({
    config: config({ timeoutFactor: 3 }),
    seed: 8,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  const old = calls.filter((c) => c.cmd[0] === "old");
  expect(old[0]!.timeoutMs).toBe(600_000);
  expect(old[1]!.timeoutMs).toBe(300);
  expect(calls.filter((c) => c.cmd[0] === "new")[1]!.timeoutMs).toBe(150);
});

test("a crashing candidate stops the run and names it with its error output", async () => {
  const { calls, runSlot } = fakeRunner({ old: () => 100, new: () => 50 }, { new: 3 });
  const o = await compare({
    config: config({ aaRepeats: 2 }),
    seed: 9,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  expect(o.category).toBe("failed");
  expect(o.failure).toEqual({
    candidate: "new",
    detail: "exited with code 3",
    stderrPath: expect.stringMatching(/stderr\.txt$/),
  });
  expect(calls.filter((c) => c.cmd[0] === "new").length).toBe(1);
  expect(o.runs.used).toBe(0);
});

test("a crashing baseline during the A/A check is a failure, not noise", async () => {
  const { runSlot } = fakeRunner({ old: () => 100, new: () => 50 }, { old: 1 });
  const o = await compare({
    config: config({ aaRepeats: 2 }),
    seed: 10,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  expect(o.category).toBe("failed");
  expect(o.failure?.candidate).toBe("old");
});

test("helpers: item substitution and relative gain", () => {
  expect(commandFor({ name: "x", command: "c", args: ["{item}/{item}", "k"] }, "i")).toEqual([
    "c",
    "i/i",
    "k",
  ]);
  expect(relativeGain(100, 80, "lower")).toBeCloseTo(0.2);
  expect(relativeGain(100, 80, "higher")).toBeCloseTo(-0.2);
});

test("the memory metric picks the candidate that uses less memory, even when it is slower", async () => {
  const { calls, runSlot } = fakeRunner(
    { old: (n) => 100 + wobble(n), new: (n) => 150 + wobble(n) },
    {},
    {
      old: (n) => ({ peakMemoryBytes: 1000 + wobble(n) }),
      new: (n) => ({ peakMemoryBytes: 700 + wobble(n) }),
    },
  );
  const o = await compare({
    config: config({ metric: "peakMemoryBytes", sampleIntervalMs: 25 }),
    seed: 4,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  expect(o.category).toBe("win");
  expect(o.metric).toBe("peakMemoryBytes");
  expect(o.interval!.lower).toBeGreaterThan(0.2);
  expect(o.runs.unknown).toBe(0);
  expect(calls.every((c) => c.sampleIntervalMs === 25)).toBe(true);
});

test("runs with no memory reading are left out of the statistics and counted", async () => {
  // Every third run of each candidate has no reading.
  const memory = (base: number) => (n: number) => ({
    peakMemoryBytes: n % 3 === 0 ? null : base + wobble(n),
  });
  const { runSlot } = fakeRunner(
    { old: (n) => 100 + wobble(n), new: (n) => 100 + wobble(n) },
    {},
    { old: memory(1000), new: memory(700) },
  );
  const o = await compare({
    config: config({ metric: "peakMemoryBytes" }),
    seed: 5,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  expect(o.category).toBe("win");
  expect(o.runs.unknown).toBeGreaterThan(0);
});

test("the candidate's own CPU time reaches the busy guard", async () => {
  // Three snapshots per slot (before gap, start, end); 90% busy only while a run is going.
  let i = 0;
  let busyMs = 0;
  const busyDuringRuns: LoadSource = {
    snapshot: () => {
      if (i++ % 3 === 2) busyMs += 900;
      return { busyMs, totalMs: i * 1000 };
    },
  };
  const own = (cpuMs: number | null) =>
    compare({
      config: config({ maxRuns: 20 }),
      seed: 6,
      ...fakeRunner(
        { old: (n) => 100 + wobble(n), new: (n) => 80 + wobble(n) },
        {},
        { old: () => ({ cpuMs }), new: () => ({ cpuMs }) },
      ),
      load: busyDuringRuns,
      sleep: noSleep,
    });
  // All of the busy time is the candidate itself, so nothing is re-done.
  expect((await own(900)).runs.redone).toBe(0);
  i = 0;
  busyMs = 0;
  expect((await own(null)).runs.redone).toBeGreaterThan(0);
});

test("a CPU reading of 0 counts as too small, not as missing, in both the A/A check and the comparison", async () => {
  // Every third run reads 0 ms of CPU time (Windows counts it in ~15.6 ms steps).
  const cpu = (base: number) => (n: number) => ({ cpuMs: n % 3 === 0 ? 0 : base + wobble(n) });
  const { runSlot } = fakeRunner(
    { old: (n) => 100 + wobble(n), new: (n) => 100 + wobble(n) },
    {},
    { old: cpu(100), new: cpu(70) },
  );
  const o = await compare({
    config: config({ metric: "cpuMs", aaRepeats: 5 }),
    seed: 7,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  expect(o.category).toBe("win");
  expect(o.runs.unknown).toBe(0);
  expect(o.runs.tooSmall).toBeGreaterThan(0);
});

test("a candidate's cwd reaches runSlot, and a candidate without one gets none", async () => {
  const { calls, runSlot } = fakeRunner({ old: () => 100, new: () => 80 });
  const c = config();
  const cfg = config({
    candidates: [
      { ...c.candidates[0], cwd: "/wt/best" },
      { ...c.candidates[1], cwd: "/wt/attempt" },
    ],
  });
  await compare({ config: cfg, seed: 5, runSlot, load: idle, sleep: noSleep });
  expect(calls.find((x) => x.cmd[0] === "old")!.cwd).toBe("/wt/best");
  expect(calls.find((x) => x.cmd[0] === "new")!.cwd).toBe("/wt/attempt");
  const plain = fakeRunner({ old: () => 100, new: () => 80 });
  await compare({ config: config(), seed: 5, runSlot: plain.runSlot, load: idle, sleep: noSleep });
  expect(plain.calls.every((x) => !("cwd" in x))).toBe(true);
});

test("the prune hook drops a clearly worse candidate early, item by item", async () => {
  // Always worse, but too spread out for the stopping rule to call it quickly.
  const times = { old: () => 100, new: (n: number) => (n % 2 ? 105 : 175) };
  const cfg = config({ items: ["a", "b", "c", "d", "e", "f"], maxRuns: 300 });
  const pruned = await compare({
    config: cfg,
    seed: 6,
    ...fakeRunner(times),
    load: idle,
    sleep: noSleep,
    prune: { minTasks: 5 },
  });
  expect(pruned.category).toBe("loss");
  expect(pruned.pruned).toMatch(/clearly worse after \d+ tasks/);
  const plain = await compare({
    config: cfg,
    seed: 6,
    ...fakeRunner(times),
    load: idle,
    sleep: noSleep,
  });
  expect(plain.pruned).toBeUndefined();
  expect(plain.runs.used).toBeGreaterThan(pruned.runs.used);
});

test("with fewer items than minTasks the prune hook never runs", async () => {
  const o = await compare({
    config: config(),
    seed: 7,
    ...fakeRunner({ old: () => 100, new: (n) => (n % 2 ? 105 : 175) }),
    load: idle,
    sleep: noSleep,
    prune: { minTasks: 5 },
  });
  expect(o.pruned).toBeUndefined();
});

const three = (over: Partial<Config> = {}): Config =>
  config({
    candidates: [
      { name: "pw", command: "pw", args: [] },
      { name: "ab", command: "ab", args: [] },
      { name: "me", command: "me", args: [] },
    ],
    ...over,
  });

test("three candidates: yours (last) is compared with each rival, each with its own answer", async () => {
  const { compareAll } = await import("./compare.ts");
  const { runSlot } = fakeRunner({
    pw: (n) => 100 + wobble(n),
    ab: (n) => 60 + wobble(n),
    me: (n) => 80 + wobble(n),
  });
  const r = await compareAll({ config: three(), seed: 5, runSlot, load: idle, sleep: noSleep });
  expect(r.outcomes.map((o) => [o.baseline, o.candidate, o.category])).toEqual([
    ["pw", "me", "win"],
    ["ab", "me", "loss"],
  ]);
  // Medians per candidate and item, for every built-in reading.
  expect(r.medians.me!.a!.wallMs).toBeGreaterThan(79);
  expect(r.medians.ab!.b!.peakMemoryBytes).toBe(1000);
  expect(r.tally.me!.a!.failed).toBe(0);
  expect(r.tally.me!.a!.runs).toBeGreaterThan(0);
});

test("count mode: failed runs are tallied and left out instead of stopping", async () => {
  const { compareAll } = await import("./compare.ts");
  const { runSlot } = fakeRunner(
    { old: (n) => 100 + wobble(n), new: (n) => 80 + wobble(n) },
    {},
    { new: (n) => (n % 4 === 0 ? { exitCode: 1 } : {}) },
  );
  const r = await compareAll({
    config: config({ onFailure: "count" }),
    seed: 6,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  expect(r.outcomes[0]!.category).toBe("win");
  const cells = Object.values(r.tally.new!);
  expect(cells.reduce((s, c) => s + c.failed, 0)).toBeGreaterThan(0);
  expect(Object.values(r.tally.old!).reduce((s, c) => s + c.failed, 0)).toBe(0);
  // A run that could not start still stops the comparison.
  const broken = fakeRunner(
    { old: () => 100, new: () => 80 },
    {},
    { new: () => ({ exitCode: null }) },
  );
  const stopped = await compareAll({
    config: config({ onFailure: "count" }),
    seed: 6,
    runSlot: broken.runSlot,
    load: idle,
    sleep: noSleep,
  });
  expect(stopped.outcomes[0]!.category).toBe("failed");
  expect(stopped.outcomes[0]!.failure!.detail).toBe("could not start");
});

test("a reported metric is compared from the BENCH numbers, not wall time", async () => {
  const { compareAll } = await import("./compare.ts");
  const { runSlot, calls } = fakeRunner(
    { old: () => 50, new: () => 500 },
    {},
    {
      old: (n) => ({ reported: { actionMs: 20 + wobble(n) } }),
      new: (n) => ({ reported: { actionMs: 10 + wobble(n) } }),
    },
  );
  const r = await compareAll({
    config: config({ metric: "actionMs" }),
    seed: 7,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  expect(r.outcomes[0]!.category).toBe("win");
  expect(r.medians.new!.a!.actionMs).toBeLessThan(15);
  expect(calls.every((c) => c.reported === true)).toBe(true);
});

test("setup, version checks and teardown: a mismatch stops before measuring, teardown still runs", async () => {
  const { compareAll } = await import("./compare.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "bmx-version-"));
  const out = join(dir, "out.txt");
  writeFileSync(out, "Version 1.66.0\n");
  const seen: string[] = [];
  const runSlot = async (opts: SlotCall): Promise<SlotResult> => {
    seen.push(String(opts.slot));
    return {
      wallMs: 10,
      exitCode: 0,
      timedOut: false,
      signal: null,
      peakMemoryBytes: 1,
      cpuMs: 1,
      cpuScope: "tree",
      stdoutPath: opts.slot === "version-0" ? out : join(dir, "none.txt"),
      stderrPath: join(dir, "none-err.txt"),
    };
  };
  const r = await compareAll({
    config: config({
      setup: { command: "s", args: [] },
      teardown: { command: "t", args: [] },
      candidates: [
        {
          name: "old",
          command: "old",
          args: [],
          version: { command: "v", args: [], contains: "1.65.0" },
        },
        { name: "new", command: "new", args: [] },
      ],
    }),
    seed: 1,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  expect(seen).toEqual(["setup", "version-0", "teardown"]);
  expect(r.outcomes[0]!.category).toBe("failed");
  const { explain } = await import("./explain.ts");
  expect(explain(r.outcomes[0]!)).toStartWith(
    'No answer: old\'s version check printed "Version 1.66.0", expected "1.65.0".',
  );
  expect(r.versions).toEqual({ old: "Version 1.66.0" });
  const { rmSync } = await import("node:fs");
  rmSync(dir, { recursive: true, force: true });
});

test("a failing before step stops the run with a named reason; a failing teardown is only a warning", async () => {
  const { compareAll } = await import("./compare.ts");
  const { runSlot, calls } = fakeRunner(
    { old: () => 100, new: () => 80, warm: () => 1, down: () => 1 },
    { warm: 2, down: 3 },
  );
  const r = await compareAll({
    config: config({
      teardown: { command: "down", args: [] },
      candidates: [
        { name: "old", command: "old", args: [] },
        { name: "new", command: "new", args: [], before: { command: "warm", args: ["{item}"] } },
      ],
    }),
    seed: 2,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  const o = r.outcomes[0]!;
  expect(o.category).toBe("failed");
  expect(o.failure!.candidate).toBe("new");
  expect(o.failure!.detail).toBe('before step "warm {item}" exited with code 2');
  const warm = calls.find((c) => c.cmd[0] === "warm")!;
  expect(warm.env).toEqual({ BENCH_ITEM: warm.cmd[1]!, BENCH_CANDIDATE: "new" });
  expect(r.warnings).toEqual([
    'Warning: teardown "down" exited with code 3; its error output is in /runs/teardown/stderr.txt.',
  ]);
});

test("before and after steps run around every run of their candidate only", async () => {
  const { compareAll } = await import("./compare.ts");
  const { runSlot, calls } = fakeRunner({
    old: (n) => 100 + wobble(n),
    new: (n) => 80 + wobble(n),
    pre: () => 1,
    post: () => 1,
  });
  await compareAll({
    config: config({
      candidates: [
        { name: "old", command: "old", args: [] },
        {
          name: "new",
          command: "new",
          args: [],
          before: { command: "pre", args: [] },
          after: { command: "post", args: [] },
        },
      ],
    }),
    seed: 3,
    runSlot,
    load: idle,
    sleep: noSleep,
  });
  const order = calls.map((c) => c.cmd[0]);
  const news = order.filter((c) => c === "new").length;
  expect(order.filter((c) => c === "pre").length).toBe(news);
  expect(order.filter((c) => c === "post").length).toBe(news);
  order.forEach((c, i) => {
    if (c === "new") {
      expect(order[i - 1]).toBe("pre");
      expect(order[i + 1]).toBe("post");
    }
  });
});

test("a comparison that has its answer stops counting runs while another one goes on", async () => {
  const { compareAll } = await import("./compare.ts");
  const { runSlot } = fakeRunner({
    pw: (n) => 200 + wobble(n),
    ab: (n) => 80 + ((n * 37) % 41) - 20,
    me: (n) => 80 + ((n * 53) % 41) - 20,
  });
  const r = await compareAll({ config: three(), seed: 5, runSlot, load: idle, sleep: noSleep });
  const [pw, ab] = r.outcomes;
  expect(pw!.category).toBe("win");
  expect(ab!.runs.used).toBeGreaterThan(pw!.runs.used);
});
