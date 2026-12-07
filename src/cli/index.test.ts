import { expect, test } from "bun:test";
import { LAYER } from "./index.ts";

test("cli layer loads", () => {
  expect(LAYER).toBe("cli");
});
