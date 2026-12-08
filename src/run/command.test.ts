import { expect, test } from "bun:test";
import { slotTimeoutMs } from "./command.ts";

test("no pilot runs: the first-run ceiling, 10 minutes by default", () => {
  expect(slotTimeoutMs({ pilotMs: [] })).toBe(600_000);
  expect(slotTimeoutMs({ pilotMs: [], firstRunCeilingMs: 1234 })).toBe(1234);
});

test("with pilots: median × 5 by default, or a custom factor", () => {
  expect(slotTimeoutMs({ pilotMs: [100, 300, 200] })).toBe(1000);
  expect(slotTimeoutMs({ pilotMs: [100, 300, 200], factor: 2 })).toBe(400);
  expect(slotTimeoutMs({ pilotMs: [100, 200] })).toBe(750);
});

test("non-finite pilot times are ignored", () => {
  expect(slotTimeoutMs({ pilotMs: [Number.NaN, 100, Infinity] })).toBe(500);
  expect(slotTimeoutMs({ pilotMs: [Number.NaN], firstRunCeilingMs: 42 })).toBe(42);
});

test("a zero, negative or non-finite factor is rejected", () => {
  for (const factor of [0, -1, Number.NaN, Infinity]) {
    expect(() => slotTimeoutMs({ pilotMs: [1], factor })).toThrow(RangeError);
  }
  expect(() => slotTimeoutMs({ pilotMs: [], firstRunCeilingMs: 0 })).toThrow(RangeError);
});

test("metricReading reads built-ins and reported names", async () => {
  const { metricReading, isBuiltinMetric } = await import("./command.ts");
  expect(metricReading({ wallMs: 5 }, "wallMs")).toBe(5);
  expect(metricReading({ cpuMs: 0 }, "cpuMs")).toBe("too-small");
  expect(metricReading({ reported: { actionMs: 9 } }, "actionMs")).toBe(9);
  expect(metricReading({ reported: { actionMs: 0 } }, "actionMs")).toBe("missing");
  expect(metricReading({ reported: { actionMs: -1 } }, "actionMs")).toBe("missing");
  expect(metricReading({}, "actionMs")).toBe("missing");
  expect(isBuiltinMetric("peakMemoryBytes")).toBe(true);
  expect(isBuiltinMetric("actionMs")).toBe(false);
});
