import { expect, test } from "bun:test";
import type { SlotResult } from "./command.ts";
import type { CpuTicks, LoadSource } from "./load.ts";
import { autoBusyCheck, runSlots } from "./loop.ts";
import { buildSchedule, type Slot } from "./schedule.ts";

// Each slot takes three snapshots; busy[k] is the busy % (out of 1000 ms) for window k.
function fakeLoad(busy: (window: number) => number): LoadSource {
  let t: CpuTicks = { busyMs: 0, totalMs: 0 };
  let n = 0;
  return {
    snapshot() {
      if (n > 0) {
        const pct = busy(n - 1);
        t = { busyMs: t.busyMs + pct * 10, totalMs: t.totalMs + 1000 };
      }
      n++;
      return t;
    },
  };
}

// Windows per slot run: snapshot 0→1 is "before", 1→2 "during", 2→3 is the gap to the next slot.
const before = (run: number) => run * 3;
const during = (run: number) => run * 3 + 1;

const slots = buildSchedule({ candidates: ["x", "y"], items: ["a", "b"], repeats: 1, seed: 1 });
const noSleep = async () => {};
// One 100 ms window before each run and no waiting for quiet: three snapshots per slot.
const classic = { pollMs: 100, quietWindowMs: 100, maxWaitMs: 0 };

function recorder(result: (slot: Slot, call: number) => string = () => "ok") {
  const calls: number[] = [];
  return {
    calls,
    runOne: async (slot: Slot) => {
      calls.push(slot.index);
      return { result: result(slot, calls.length - 1) };
    },
  };
}

test("only the disturbed slot runs again, and last", async () => {
  const r = recorder();
  const out = await runSlots({
    ...classic,
    slots,
    runOne: r.runOne,
    sleep: noSleep,
    load: fakeLoad((w) => (w === during(1) ? 90 : 10)),
  });
  expect(r.calls).toEqual([0, 1, 2, 3, 1]);
  expect(out.results.map((x) => [x.slot.index, x.attempt])).toEqual([
    [0, 0],
    [2, 0],
    [3, 0],
    [1, 1],
  ]);
  const again = out.results.at(-1)!.slot;
  expect(again).toBe(slots[1]!);
  expect(out.disturbed).toHaveLength(1);
  expect(out.disturbed[0]).toMatchObject({ attempt: 0, beforeBusy: 10, duringBusy: 90 });
  expect(out.dropped).toEqual([]);
});

test("a busy reading before the slot also counts as disturbed", async () => {
  const r = recorder();
  const out = await runSlots({
    ...classic,
    slots,
    runOne: r.runOne,
    sleep: noSleep,
    load: fakeLoad((w) => (w === before(0) ? 80 : 0)),
  });
  expect(r.calls).toEqual([0, 1, 2, 3, 0]);
  expect(out.disturbed[0]).toMatchObject({ beforeBusy: 80, duringBusy: 0 });
});

test("a slot disturbed past maxRequeues is dropped", async () => {
  const r = recorder();
  const two = slots.slice(0, 2);
  const out = await runSlots({
    ...classic,
    slots: two,
    runOne: r.runOne,
    sleep: noSleep,
    maxRequeues: 2,
    // Slot 0 always reads busy during its run; slot 1 is quiet.
    load: fakeLoad((w) => (w % 3 === 1 && r.calls.at(-1) === 0 ? 95 : 0)),
  });
  expect(r.calls).toEqual([0, 1, 0, 0]);
  expect(out.dropped).toEqual([two[0]!]);
  expect(out.disturbed.map((d) => [d.attempt, d.requeued])).toEqual([
    [0, true],
    [1, true],
    [2, false],
  ]);
  expect(out.results.map((x) => x.slot.index)).toEqual([1]);
});

test("a failure or timeout on an idle machine is kept as a result", async () => {
  const r = recorder((slot) => (slot.index === 2 ? "timeout" : "ok"));
  const out = await runSlots({
    ...classic,
    slots,
    runOne: r.runOne,
    sleep: noSleep,
    load: fakeLoad(() => 5),
  });
  expect(r.calls).toEqual([0, 1, 2, 3]);
  expect(out.results.map((x) => x.result)).toEqual(["ok", "ok", "timeout", "ok"]);
  expect(out.disturbed).toEqual([]);
});

test("a failure while the machine is busy is re-run", async () => {
  const r = recorder((slot, call) => (slot.index === 0 && call === 0 ? "failed" : "ok"));
  const out = await runSlots({
    ...classic,
    slots,
    runOne: r.runOne,
    sleep: noSleep,
    load: fakeLoad((w) => (w === during(0) ? 70 : 0)),
  });
  expect(r.calls).toEqual([0, 1, 2, 3, 0]);
  expect(out.disturbed[0]!.result).toBe("failed");
  expect(out.results.map((x) => x.result)).toEqual(["ok", "ok", "ok", "ok"]);
});

test("the candidate's own CPU time is left out of the during reading", async () => {
  const out = await runSlots({
    ...classic,
    slots: slots.slice(0, 1),
    runOne: async () => ({ result: "ok", cpuMs: 700 }),
    sleep: noSleep,
    load: fakeLoad((w) => (w === during(0) ? 90 : 0)),
  });
  expect(out.disturbed).toEqual([]);
  expect(out.results).toHaveLength(1);
});

test("own CPU time is read only from SlotRun.cpuMs, never from result.cpuMs", async () => {
  const result: SlotResult = {
    wallMs: 1000,
    exitCode: 0,
    timedOut: false,
    signal: null,
    peakMemoryBytes: null,
    cpuMs: 700,
    cpuScope: "tree",
    stdoutPath: "o",
    stderrPath: "e",
  };
  const run = (cpuMs?: number) =>
    runSlots({
      ...classic,
      slots: slots.slice(0, 1),
      runOne: async () => ({ result, cpuMs }),
      sleep: noSleep,
      load: fakeLoad((w) => (w === during(0) ? 90 : 0)),
      maxRequeues: 0,
    });
  // The result carries 700 ms of CPU time, but without SlotRun.cpuMs the run counts as busy.
  expect((await run()).dropped).toHaveLength(1);
  expect((await run(700)).results).toHaveLength(1);
});

test("the before gap is slept for every slot", async () => {
  const waits: number[] = [];
  await runSlots({
    ...classic,
    slots,
    runOne: async () => ({ result: 1 }),
    sleep: async (ms) => void waits.push(ms),
    pollMs: 7,
    load: fakeLoad(() => 0),
  });
  expect(waits).toEqual([7, 7, 7, 7]);
});

test("bad options throw", async () => {
  const base = { ...classic, slots, runOne: async () => ({ result: 1 }), sleep: noSleep };
  await expect(runSlots({ ...base, threshold: 101 })).rejects.toThrow(RangeError);
  await expect(runSlots({ ...base, threshold: Number.NaN })).rejects.toThrow(RangeError);
  await expect(runSlots({ ...base, maxRequeues: 1.5 })).rejects.toThrow(RangeError);
  await expect(runSlots({ ...base, maxRequeues: -1 })).rejects.toThrow(RangeError);
  await expect(runSlots({ ...base, pollMs: 0 })).rejects.toThrow(RangeError);
  await expect(runSlots({ ...base, maxWaitMs: -1 })).rejects.toThrow(RangeError);
  await expect(runSlots({ ...base, threshold: () => 120 })).rejects.toThrow(RangeError);
});

test("prepare and finish run outside the busy snapshots", async () => {
  const events: string[] = [];
  const load: LoadSource = {
    snapshot() {
      events.push("snap");
      return { busyMs: 0, totalMs: 0 };
    },
  };
  const one = slots.slice(0, 1);
  const out = await runSlots({
    ...classic,
    slots: one,
    load,
    sleep: noSleep,
    runOne: async () => {
      events.push("run");
      return { result: "ok" };
    },
    prepare: async () => {
      events.push("prepare");
    },
    finish: async (_slot, result) => {
      events.push(`finish:${result}`);
    },
  });
  expect(events).toEqual(["prepare", "snap", "snap", "run", "snap", "finish:ok"]);
  expect(out.results).toHaveLength(1);
});

test("checkDuring false keeps runs whose own launched processes made the machine busy", async () => {
  const r = recorder();
  const out = await runSlots({
    ...classic,
    slots,
    runOne: r.runOne,
    sleep: noSleep,
    checkDuring: false,
    load: fakeLoad((w) => (w % 3 === 1 ? 80 : w === before(2) ? 90 : 10)),
  });
  // Every busy during-window is ignored; only the busy before-window of run 2 re-runs its slot.
  expect(r.calls).toEqual([0, 1, 2, 3, 2]);
  expect(out.disturbed).toHaveLength(1);
  expect(out.disturbed[0]).toMatchObject({ beforeBusy: 90, duringBusy: 80 });
  expect(out.dropped).toEqual([]);
});

test("waits for a quiet second before running instead of re-running later", async () => {
  const r = recorder();
  const waits: number[] = [];
  const seen: [number, boolean][] = [];
  const out = await runSlots({
    slots: slots.slice(0, 1),
    runOne: r.runOne,
    sleep: async (ms) => void waits.push(ms),
    // 250 ms windows: the first six are busy, then the machine calms down.
    load: fakeLoad((w) => (w < 6 ? 90 : 0)),
    onWait: (_slot, ms, quiet) => void seen.push([ms, quiet]),
  });
  expect(r.calls).toEqual([0]);
  expect(out.disturbed).toEqual([]);
  expect(out.results).toHaveLength(1);
  // A 1 s window (4 polls) first reads under 50% after 8 polls.
  expect(waits).toEqual(Array(8).fill(250));
  expect(seen).toEqual([[2000, true]]);
});

test("a machine that never calms down runs after the longest wait and counts as busy", async () => {
  const r = recorder();
  const out = await runSlots({
    slots: slots.slice(0, 1),
    runOne: r.runOne,
    sleep: noSleep,
    maxWaitMs: 1000,
    maxRequeues: 0,
    load: fakeLoad(() => 90),
  });
  expect(r.calls).toEqual([0]);
  expect(out.disturbed[0]).toMatchObject({ beforeBusy: 90, requeued: false });
  expect(out.dropped).toHaveLength(1);
});

test("the busy line can differ per slot", async () => {
  const r = recorder();
  const out = await runSlots({
    ...classic,
    slots,
    runOne: r.runOne,
    sleep: noSleep,
    maxRequeues: 0,
    threshold: (slot) => (slot.index === 1 ? 70 : 50),
    load: fakeLoad(() => 60),
  });
  expect(out.results.map((x) => x.slot.index)).toEqual([1]);
});

test("a busy run whose re-runs ran out is kept and marked when it succeeded; a failed one is dropped", async () => {
  const r = recorder((slot) => (slot.index === 0 ? "ok" : "failed"));
  const out = await runSlots({
    ...classic,
    slots: slots.slice(0, 2),
    runOne: r.runOne,
    sleep: noSleep,
    maxRequeues: 1,
    keepBusy: (result) => result === "ok",
    load: fakeLoad(() => 95),
  });
  expect(r.calls).toEqual([0, 1, 0, 1]);
  expect(out.busyKept).toBe(1);
  expect(out.results).toEqual([{ slot: slots[0]!, result: "ok", attempt: 1, busy: true }]);
  expect(out.dropped).toEqual([slots[1]!]);
});

test("a candidate whose first 3 quiet-start runs are all busy during switches to before-only", async () => {
  const four = buildSchedule({
    candidates: ["x"],
    items: ["a", "b", "c", "d"],
    repeats: 1,
    seed: 1,
  });
  const auto = autoBusyCheck();
  const out = await runSlots({
    ...classic,
    slots: four,
    runOne: recorder().runOne,
    sleep: noSleep,
    maxRequeues: 0,
    checkDuring: auto.as((slot) => slot.candidate),
    load: fakeLoad((w) => (w % 3 === 1 ? 90 : 0)),
  });
  expect(out.dropped).toHaveLength(3);
  expect(out.results).toHaveLength(1);
  expect(auto.switched).toEqual(["x"]);
  expect(auto.seen.get("x")).toEqual({ runs: 4, busy: 4 });

  // Remembered from earlier runs: before-only from the start, and no switch is reported.
  const known = autoBusyCheck({ beforeOnly: ["x"] });
  const again = await runSlots({
    ...classic,
    slots: four,
    runOne: recorder().runOne,
    sleep: noSleep,
    maxRequeues: 0,
    checkDuring: known.as((slot) => slot.candidate),
    load: fakeLoad((w) => (w % 3 === 1 ? 90 : 0)),
  });
  expect(again.results).toHaveLength(4);
  expect(known.switched).toEqual([]);
});

test("stored results are kept without running or preparing", async () => {
  const r = recorder();
  const prepared: number[] = [];
  const kept: [number, boolean | undefined][] = [];
  const out = await runSlots({
    ...classic,
    slots,
    runOne: r.runOne,
    sleep: noSleep,
    load: fakeLoad(() => 0),
    prepare: async (slot) => void prepared.push(slot.index),
    done: (slot) =>
      slot.index % 2 === 0 ? { result: "stored", busy: slot.index === 2 } : undefined,
    onKept: (k) => void kept.push([k.slot.index, k.resumed]),
  });
  expect(r.calls).toEqual([1, 3]);
  expect(prepared).toEqual([1, 3]);
  expect(kept).toEqual([
    [0, true],
    [1, undefined],
    [2, true],
    [3, undefined],
  ]);
  expect(out.busyKept).toBe(1);
});
