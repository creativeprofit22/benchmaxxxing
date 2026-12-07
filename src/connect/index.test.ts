import { expect, test } from "bun:test";
import { LAYER } from "./index.ts";

test("connect layer loads", () => {
  expect(LAYER).toBe("connect");
});
