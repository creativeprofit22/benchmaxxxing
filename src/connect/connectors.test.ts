import { expect, test } from "bun:test";
import { agentConnectors, connectors } from "./connectors.ts";

test("the registry knows the command connector", () => {
  expect(connectors.names()).toContain("command");
  expect(connectors.get("command").name).toBe("command");
  expect(() => connectors.get("nope")).toThrow('Unknown connector "nope". Registered: command.');
});

test("the agent registry knows the fake and GG Coder connectors and their models", () => {
  expect(agentConnectors.names()).toEqual(["fake", "ggcoder"]);
  expect(agentConnectors.get("fake").models).toEqual(["fake"]);
  expect(agentConnectors.get("ggcoder").models).toEqual(["sonnet", "opus"]);
  expect(() => agentConnectors.get("codex")).toThrow(
    'Unknown agent connector "codex". Registered: fake, ggcoder.',
  );
});
