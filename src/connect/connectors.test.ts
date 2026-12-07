import { expect, test } from "bun:test";
import { connectors } from "./connectors.ts";

test("the registry knows the command connector", () => {
  expect(connectors.names()).toContain("command");
  expect(connectors.get("command").name).toBe("command");
  expect(() => connectors.get("nope")).toThrow('Unknown connector "nope". Registered: command.');
});
