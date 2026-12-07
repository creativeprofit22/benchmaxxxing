import { expect, test } from "bun:test";
import {
  DEFAULT_INTERVAL_MS,
  pollPeakMemory,
  samplePeakMemory,
  type ProbeReading,
} from "./sampler.ts";

// Timers run only when the test says so.
function manualTimers() {
  const pending: (() => void)[] = [];
  return {
    setTimer: (fn: () => void) => pending.push(fn),
    clearTimer: () => void (pending.length = 0),
    async fire() {
      await Bun.sleep(0);
      pending.splice(0).forEach((fn) => fn());
      await Bun.sleep(0);
    },
  };
}

test("the default interval is 50 ms", () => {
  expect(DEFAULT_INTERVAL_MS).toBe(50);
});

test("no successful reading gives unknown memory and CPU, never 0", async () => {
  const t = manualTimers();
  const s = pollPeakMemory(1, { probe: async () => undefined, method: "fake", ...t });
  await t.fire();
  const r = await s.stop();
  expect(r.peakBytes).toBeNull();
  expect(r.cpuMs).toBeNull();
  expect(r.cpuScope).toBeNull();
  expect(r.readings).toBe(0);
  expect(r.polls).toBeGreaterThan(0);
});

test("a zero or failing reading counts as no reading", async () => {
  const t = manualTimers();
  const probes = [
    async () => ({ bytes: 0 }),
    async (): Promise<ProbeReading> => {
      throw new Error("gone");
    },
  ];
  let i = 0;
  const s = pollPeakMemory(1, { probe: () => probes[i++ % 2]!(), method: "fake", ...t });
  await t.fire();
  expect((await s.stop()).peakBytes).toBeNull();
});

test("the peak is the largest reading and CPU the last one", async () => {
  const t = manualTimers();
  const values = [
    { bytes: 10, cpuMs: 1 },
    { bytes: 30, cpuMs: 2 },
    { bytes: 20, cpuMs: 5 },
  ];
  let i = 0;
  const s = pollPeakMemory(1, {
    probe: async () => values[i++],
    method: "fake",
    cpuScope: "tree",
    ...t,
  });
  await t.fire();
  await t.fire();
  const r = await s.stop();
  expect(r.peakBytes).toBe(30);
  expect(r.cpuMs).toBe(5);
  expect(r.cpuScope).toBe("tree");
  expect(r.readings).toBe(3);
});

test("stop waits for a probe that is still running", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const s = pollPeakMemory(1, {
    probe: async () => {
      await gate;
      return { bytes: 42 };
    },
    method: "fake",
    ...manualTimers(),
  });
  const stopped = s.stop();
  release();
  expect((await stopped).peakBytes).toBe(42);
});

test("win32 without kernel32 reports unknown readings and never polls (no ps)", async () => {
  const r = await samplePeakMemory(process.pid, {
    platform: "win32",
    win32Available: () => false,
  }).stop();
  expect(r).toMatchObject({
    peakBytes: null,
    cpuMs: null,
    cpuScope: null,
    polls: 0,
    readings: 0,
    method: "win32-unavailable",
  });
});
