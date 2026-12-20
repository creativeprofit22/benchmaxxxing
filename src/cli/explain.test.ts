import { expect, test } from "bun:test";
import { explain, percent, runNotes, type Outcome } from "./explain.ts";

const base: Outcome = {
  category: "win",
  baseline: "A",
  candidate: "B",
  direction: "lower",
  metric: "wallMs",
  interval: { lower: 0.183, upper: 0.236 },
  minEffect: 0.02,
  runs: { used: 140, max: 1000, redone: 6, dropped: 0, unknown: 0, tooSmall: 0 },
};

test("a win reads like the example", () => {
  expect(explain(base)).toBe(
    "B is 18–24% faster than A (sure). Stopped after 140 of 1,000 runs. 6 runs re-done because the machine was busy.",
  );
});

test("a loss turns the range around and says slower", () => {
  const o: Outcome = { ...base, category: "loss", interval: { lower: -0.09, upper: -0.051 } };
  expect(explain({ ...o, runs: { ...o.runs, redone: 0 } })).toBe(
    "B is 5.1–9% slower than A (sure). Stopped after 140 of 1,000 runs.",
  );
});

test("even says same speed and names the threshold", () => {
  const o: Outcome = { ...base, category: "even", interval: { lower: -0.01, upper: 0.012 } };
  expect(
    explain({
      ...o,
      runs: { used: 60, max: 1000, redone: 1, dropped: 0, unknown: 0, tooSmall: 0 },
    }),
  ).toBe(
    "B and A are the same speed: any difference is under 2% (sure). Stopped after 60 of 1,000 runs. 1 run re-done because the machine was busy.",
  );
});

test("max-reached gives both ends and says not sure", () => {
  const o: Outcome = {
    ...base,
    category: "max-reached",
    interval: { lower: -0.03, upper: 0.04 },
    runs: { used: 1000, max: 1000, redone: 0, dropped: 2, unknown: 0, tooSmall: 0 },
  };
  expect(explain(o)).toBe(
    "No clear answer: B is between 3% slower and 4% faster than A (not sure). Stopped after 1,000 of 1,000 runs. 2 runs skipped because the machine stayed busy.",
  );
  expect(explain({ ...o, interval: null })).toStartWith(
    "No clear answer: too few good runs to compare B with A.",
  );
});

test("too noisy explains why without a stop sentence", () => {
  const o: Outcome = {
    ...base,
    category: "too-noisy",
    interval: null,
    runs: { used: 0, max: 1000, redone: 0, dropped: 0, unknown: 0, tooSmall: 0 },
  };
  expect(explain(o)).toBe(
    "No answer: the machine is too noisy, because A run against itself already looked different. Close heavy programs and try again.",
  );
  expect(
    explain({ ...o, runs: { ...o.runs, redone: 9, dropped: 3, unknown: 0, tooSmall: 0 } }),
  ).toBe(
    "No answer: the machine stayed busy, so 3 runs had to be skipped. Close heavy programs and try again. 9 runs re-done because the machine was busy.",
  );
});

test("a failed candidate names it and its error output", () => {
  const o: Outcome = {
    ...base,
    category: "failed",
    interval: null,
    runs: { used: 0, max: 1000, redone: 0, dropped: 0, unknown: 0, tooSmall: 0 },
    failure: { candidate: "B", detail: "exited with code 1", stderrPath: "/r/7/stderr.txt" },
  };
  expect(explain(o)).toBe(
    "No answer: B exited with code 1. Its error output is in /r/7/stderr.txt.",
  );
});

test("the higher direction says higher and lower", () => {
  const up: Outcome = { ...base, direction: "higher", runs: { ...base.runs, redone: 0 } };
  expect(explain(up)).toStartWith("B is 18–24% higher than A (sure).");
  expect(explain({ ...up, category: "loss", interval: { lower: -0.2, upper: -0.1 } })).toStartWith(
    "B is 10–20% lower than A (sure).",
  );
  expect(explain({ ...up, category: "even" })).toStartWith(
    "B and A are the same: any difference is under 2% (sure).",
  );
});

test("numbers: percentages round sensibly and counts get commas", () => {
  expect(percent(0.183)).toBe("18");
  expect(percent(-0.0349)).toBe("3.5");
  expect(percent(0.02)).toBe("2");
  expect(percent(12.3456)).toBe("1,235");
  const tight: Outcome = { ...base, interval: { lower: 0.201, upper: 0.204 } };
  expect(explain(tight)).toStartWith("B is about 20% faster than A (sure).");
  expect(
    explain({
      ...base,
      runs: { used: 1, max: 12000, redone: 1, dropped: 0, unknown: 0, tooSmall: 0 },
    }),
  ).toEndWith("Stopped after 1 of 12,000 runs. 1 run re-done because the machine was busy.");
});

test("memory reads as uses less or more memory", () => {
  const mem: Outcome = { ...base, metric: "peakMemoryBytes", runs: { ...base.runs, redone: 0 } };
  expect(explain({ ...mem, interval: { lower: 0.3, upper: 0.35 } })).toStartWith(
    "B uses 30–35% less memory than A (sure).",
  );
  expect(explain({ ...mem, category: "loss", interval: { lower: -0.2, upper: -0.1 } })).toStartWith(
    "B uses 10–20% more memory than A (sure).",
  );
  expect(explain({ ...mem, category: "even" })).toStartWith(
    "B and A use the same memory: any difference is under 2% (sure).",
  );
  expect(
    explain({ ...mem, category: "max-reached", interval: { lower: -0.03, upper: 0.04 } }),
  ).toStartWith("No clear answer: B uses between 3% more and 4% less memory than A (not sure).");
});

test("CPU time reads as uses less or more CPU time", () => {
  const cpu: Outcome = { ...base, metric: "cpuMs", runs: { ...base.runs, redone: 0 } };
  expect(explain(cpu)).toStartWith("B uses 18–24% less CPU time than A (sure).");
  expect(
    explain({ ...cpu, category: "loss", interval: { lower: -0.09, upper: -0.051 } }),
  ).toStartWith("B uses 5.1–9% more CPU time than A (sure).");
  expect(explain({ ...cpu, category: "even" })).toStartWith(
    "B and A use the same CPU time: any difference is under 2% (sure).",
  );
});

test("runs without a reading are counted in the verdict", () => {
  const mem: Outcome = {
    ...base,
    metric: "peakMemoryBytes",
    runs: { used: 140, max: 1000, redone: 0, dropped: 0, unknown: 4, tooSmall: 0 },
  };
  expect(explain(mem)).toBe(
    "B uses 18–24% less memory than A (sure). Stopped after 140 of 1,000 runs. 4 runs had no memory reading and were left out.",
  );
  expect(explain({ ...mem, runs: { ...mem.runs, unknown: 1, tooSmall: 0 } })).toEndWith(
    "1 run had no memory reading and was left out.",
  );
});

test("runs whose reading was too small to measure get their own sentence", () => {
  const cpu: Outcome = {
    ...base,
    metric: "cpuMs",
    runs: { used: 140, max: 1000, redone: 0, dropped: 0, unknown: 1, tooSmall: 3 },
  };
  expect(explain(cpu)).toEndWith(
    "1 run had no CPU time reading and was left out. 3 runs used too little CPU time to measure and were left out.",
  );
  expect(explain({ ...cpu, runs: { ...cpu.runs, unknown: 0, tooSmall: 1 } })).toEndWith(
    "Stopped after 140 of 1,000 runs. 1 run used too little CPU time to measure and was left out.",
  );
});

test("a pruned loss says it was dropped early and why", () => {
  const o: Outcome = {
    ...base,
    category: "loss",
    interval: null,
    pruned: "clearly worse after 6 tasks (p 0.0156)",
    runs: { ...base.runs, used: 12, redone: 0 },
  };
  expect(explain(o)).toBe(
    "B is slower than A (sure). Dropped early: B was clearly worse after 6 tasks (p 0.0156). Stopped after 12 of 1,000 runs.",
  );
});

test("a reported metric reads as lower or higher on its name", async () => {
  const { explainAll } = await import("./explain.ts");
  const o: Outcome = { ...base, metric: "actionMs", runs: { ...base.runs, redone: 0, unknown: 2 } };
  expect(explain(o)).toBe(
    "B is 18–24% lower on actionMs than A (sure). Stopped after 140 of 1,000 runs. 2 runs had no actionMs reading and were left out.",
  );
  expect(explain({ ...o, category: "even" })).toStartWith(
    "B and A score the same on actionMs: any difference is under 2% (sure).",
  );
  // Several rivals: each headline and stop, shared notes once.
  expect(explainAll([o, { ...o, baseline: "C", category: "even" }])).toBe(
    "B is 18–24% lower on actionMs than A (sure). Stopped after 140 of 1,000 runs. B and C score the same on actionMs: any difference is under 2% (sure). Stopped after 140 of 1,000 runs. 2 runs had no actionMs reading and were left out.",
  );
});

test("a failure shared by every comparison is said once", async () => {
  const { explainAll } = await import("./explain.ts");
  const f: Outcome = {
    ...base,
    category: "failed",
    interval: null,
    runs: { ...base.runs, redone: 0 },
    failure: { candidate: "B", detail: "exited with code 1", stderrPath: "e.txt" },
  };
  expect(explainAll([f, { ...f, baseline: "C" }])).toBe(
    "No answer: B exited with code 1. Its error output is in e.txt.",
  );
});

test("runs kept from a busy machine are counted in the notes", () => {
  const o: Outcome = {
    ...base,
    category: "win",
    interval: { lower: 0.1, upper: 0.2 },
    runs: { ...base.runs, busyKept: 1 },
  };
  expect(explain(o)).toContain(
    "1 run taken on a busy machine was kept because its re-runs ran out.",
  );
  expect(runNotes({ redone: 2, unknown: 0, tooSmall: 0, busyKept: 3 }, "wallMs")).toBe(
    "2 runs re-done because the machine was busy. 3 runs taken on a busy machine were kept because their re-runs ran out.",
  );
  expect(explain({ ...o, runs: base.runs })).not.toContain("busy machine");
});
