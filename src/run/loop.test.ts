import { expect, test } from "bun:test";
import type { SlotResult } from "./command.ts";
import type { CpuTicks, LoadSource } from "./load.ts";
import { runSlots } from "./loop.ts";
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
  const out = await runSlots({ slots, runOne: r.runOne, sleep: noSleep, load: fakeLoad(() => 5) });
  expect(r.calls).toEqual([0, 1, 2, 3]);
  expect(out.results.map((x) => x.result)).toEqual(["ok", "ok", "timeout", "ok"]);
  expect(out.disturbed).toEqual([]);
});

test("a failure while the machine is busy is re-run", async () => {
  const r = recorder((slot, call) => (slot.index === 0 && call === 0 ? "failed" : "ok"));
  const out = await runSlots({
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
    slots,
    runOne: async () => ({ result: 1 }),
    sleep: async (ms) => void waits.push(ms),
    beforeGapMs: 7,
    load: fakeLoad(() => 0),
  });
  expect(waits).toEqual([7, 7, 7, 7]);
});

test("bad options throw", async () => {
  const base = { slots, runOne: async () => ({ result: 1 }), sleep: noSleep };
  await expect(runSlots({ ...base, threshold: 101 })).rejects.toThrow(RangeError);
  await expect(runSlots({ ...base, threshold: Number.NaN })).rejects.toThrow(RangeError);
  await expect(runSlots({ ...base, maxRequeues: 1.5 })).rejects.toThrow(RangeError);
  await expect(runSlots({ ...base, maxRequeues: -1 })).rejects.toThrow(RangeError);
  await expect(runSlots({ ...base, beforeGapMs: -1 })).rejects.toThrow(RangeError);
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
