import { expect, test } from "bun:test";
import { busyBetween, osLoadSampler, osLoadSource, sampleLoad } from "./load.ts";

test("samples stay within 0-100", async () => {
  const s = osLoadSampler(10);
  for (let i = 0; i < 3; i++) {
    const v = await s.sample();
    expect(v).toBeGreaterThanOrEqual(0);
    expect(v).toBeLessThanOrEqual(100);
  }
});

const cpu = (user: number, idle: number) => ({ times: { user, nice: 0, sys: 0, idle, irq: 0 } });

test("sampleLoad sums ticks across cores", () => {
  expect(sampleLoad(() => [cpu(10, 90), cpu(30, 70)])).toEqual({ busyMs: 40, totalMs: 200 });
});

test("osLoadSource returns real ticks", () => {
  const t = osLoadSource.snapshot();
  expect(t.totalMs).toBeGreaterThanOrEqual(t.busyMs);
});

test("busyBetween is the busy share of the elapsed ticks", () => {
  expect(busyBetween({ busyMs: 100, totalMs: 1000 }, { busyMs: 400, totalMs: 2000 })).toBe(30);
});

test("busyBetween takes out the candidate's own CPU time", () => {
  const a = { busyMs: 0, totalMs: 0 };
  const b = { busyMs: 800, totalMs: 1000 };
  expect(busyBetween(a, b, 600)).toBe(20);
  expect(busyBetween(a, b, Number.NaN)).toBe(80);
  expect(busyBetween(a, b, undefined)).toBe(80);
});

test("busyBetween clamps to 0-100 and is 0 with no elapsed ticks", () => {
  expect(busyBetween({ busyMs: 0, totalMs: 0 }, { busyMs: 100, totalMs: 100 }, 500)).toBe(0);
  expect(busyBetween({ busyMs: 0, totalMs: 0 }, { busyMs: 300, totalMs: 100 })).toBe(100);
  expect(busyBetween({ busyMs: 5, totalMs: 10 }, { busyMs: 5, totalMs: 10 })).toBe(0);
  expect(busyBetween({ busyMs: 5, totalMs: 10 }, { busyMs: 0, totalMs: 5 })).toBe(0);
});
