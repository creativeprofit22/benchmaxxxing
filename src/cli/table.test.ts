import { expect, test } from "bun:test";
import type { Outcome } from "./explain.ts";
import { formatValue, mdTable, medianCell, outcomeCell, renderRun, tallyCell } from "./table.ts";

const runs = { used: 40, max: 100, redone: 0, dropped: 0, unknown: 0, tooSmall: 0 };
const outcome = (over: Partial<Outcome>): Outcome => ({
  category: "win",
  baseline: "playwright",
  candidate: "drivah",
  direction: "lower",
  metric: "wallMs",
  interval: { lower: 0.58, upper: 0.67 },
  minEffect: 0.02,
  runs,
  ...over,
});

test("numbers read like drivah's tables", () => {
  expect(formatValue("wallMs", 9)).toBe("9 ms");
  expect(formatValue("wallMs", 4.54)).toBe("4.5 ms");
  expect(formatValue("actionMs", 28.4)).toBe("28 ms");
  expect(formatValue("wallMs", 560)).toBe("560 ms");
  expect(formatValue("wallMs", 1560)).toBe("1.56 s");
  expect(formatValue("peakMemoryBytes", 282 * 1024 * 1024)).toBe("282 MB");
  expect(formatValue("heapBytes", 2048)).toBe("2 KB");
  expect(formatValue("score", 1234.567)).toBe("1,234.57");
});

test("tested cells: green, even, red and not sure", () => {
  expect(outcomeCell(outcome({}))).toBe("🟢 **58–67% less time** (2.4–3x faster)");
  expect(outcomeCell(outcome({ category: "even" }))).toBe("⚪ about even");
  expect(outcomeCell(outcome({ category: "loss", interval: { lower: -0.14, upper: -0.1 } }))).toBe(
    "🔴 **10–14% more time**",
  );
  expect(
    outcomeCell(outcome({ category: "max-reached", interval: { lower: -0.02, upper: 0.08 } })),
  ).toBe("❔ not sure (−2 to 8%)");
  expect(outcomeCell(outcome({ metric: "peakMemoryBytes" }))).toBe("🟢 **58–67% less memory**");
  expect(outcomeCell(outcome({ metric: "score", direction: "higher" }))).toBe(
    "🟢 **58–67% higher**",
  );
  expect(outcomeCell(outcome({ category: "failed", interval: null }))).toBe("❔ no answer");
});

test("median cells name the rival's value; tally cells count the runs that worked", () => {
  expect(medianCell("pw", 27, 9, "wallMs", "lower", 0.02)).toBe(
    "🟢 **67% less** (3x faster) (pw 27 ms)",
  );
  expect(medianCell("pw", 5.3, 5.25, "wallMs", "lower", 0.02)).toBe("⚪ about even (pw 5.3 ms)");
  expect(medianCell("pw", 100, 112, "wallMs", "lower", 0.02)).toBe("🔴 **12% more** (pw 100 ms)");
  expect(medianCell("pw", 100, 97, "wallMs", "lower", 0.02)).toBe("🟢 **3% less** (pw 100 ms)");
  expect(tallyCell({ runs: 20, failed: 0 })).toBe("✅ 20 of 20");
  expect(tallyCell({ runs: 20, failed: 4 })).toBe("⚠️ 16 of 20");
  expect(tallyCell({ runs: 20, failed: 20 })).toBe("❌ 0 of 20");
});

test("Markdown tables escape pipes", () => {
  expect(mdTable(["a", "b"], [["x|y", "z"]])).toBe("| a | b |\n|---|---|\n| x\\|y | z |");
});

test("a full run: headline, legend, metric table, runs that worked, other readings, notes", () => {
  const text = renderRun({
    candidates: ["playwright", "agent", "drivah"],
    items: ["click"],
    metric: "wallMs",
    direction: "lower",
    outcomes: [outcome({}), outcome({ baseline: "agent", category: "even" })],
    headline: ["drivah is 58–67% faster than playwright (sure)."],
    tally: {
      playwright: { click: { runs: 20, failed: 0 } },
      agent: { click: { runs: 20, failed: 4 } },
      drivah: { click: { runs: 20, failed: 0 } },
    },
    showTally: true,
    medians: {
      playwright: { click: { wallMs: 27, cpuMs: 5 } },
      agent: { click: { wallMs: 9.1, cpuMs: 4 } },
      drivah: { click: { wallMs: 9, cpuMs: 3 } },
    },
    notes: ["Stopped after 40 of 100 runs."],
  });
  expect(text).toBe(
    [
      "**drivah is 58–67% faster than playwright (sure).**",
      '🟢 = drivah better · ⚪ = about even · 🔴 = drivah worse · ❔ = not sure. "67% less" means drivah needs 33 where the other needs 100.',
      [
        "## ⚡ Time",
        "",
        "| Item | drivah | vs playwright | vs agent |",
        "|---|---|---|---|",
        "| All items (tested) | 9 ms | 🟢 **58–67% less time** (2.4–3x faster) | ⚪ about even |",
        "| click | 9 ms | 🟢 **67% less** (3x faster) (playwright 27 ms) | ⚪ about even (agent 9.1 ms) |",
        "",
        "Only the first row is a tested answer; the item rows compare medians and are information only.",
      ].join("\n"),
      [
        "## ✅ Runs that worked",
        "",
        "| Item | playwright | agent | drivah |",
        "|---|---|---|---|",
        "| click | ✅ 20 of 20 | ⚠️ 16 of 20 | ✅ 20 of 20 |",
        "| 🏆 Score | 20 of 20 | 16 of 20 | 20 of 20 |",
      ].join("\n"),
      [
        "## 📊 Other readings (information only)",
        "",
        "| Reading | playwright | agent | drivah |",
        "|---|---|---|---|",
        "| CPU time | 5 ms | 4 ms | 3 ms |",
      ].join("\n"),
      "Stopped after 40 of 100 runs.",
    ].join("\n\n"),
  );
});

test("yours failing more runs than a rival gets the fast-but-wrong line", () => {
  const text = renderRun({
    candidates: ["a", "b"],
    items: ["x"],
    metric: "wallMs",
    direction: "lower",
    outcomes: [outcome({ baseline: "a", candidate: "b" })],
    headline: ["b is faster."],
    tally: { a: { x: { runs: 10, failed: 0 } }, b: { x: { runs: 10, failed: 3 } } },
    showTally: true,
    medians: {},
    notes: [],
  });
  expect(text).toContain("Fast but wrong? b failed 3 of 10 runs, a 0 of 10.");
});
