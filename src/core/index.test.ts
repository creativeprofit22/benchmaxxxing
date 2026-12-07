import { expect, test } from "bun:test";
import { LAYER } from "./index.ts";

test("core layer loads", () => {
  expect(LAYER).toBe("core");
});
