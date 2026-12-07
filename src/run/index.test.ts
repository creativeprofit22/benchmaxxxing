import { expect, test } from "bun:test";
import { LAYER } from "./index.ts";

test("run layer loads", () => {
  expect(LAYER).toBe("run");
});
