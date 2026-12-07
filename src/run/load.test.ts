import { expect, test } from "bun:test";
import { osLoadSampler } from "./load.ts";

test("samples stay within 0-100", async () => {
  const s = osLoadSampler(10);
  for (let i = 0; i < 3; i++) {
    const v = await s.sample();
    expect(v).toBeGreaterThanOrEqual(0);
    expect(v).toBeLessThanOrEqual(100);
  }
});
