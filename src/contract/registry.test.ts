import { expect, test } from "bun:test";
import { createRegistry } from "./registry.ts";

test("register and get by name", () => {
  const r = createRegistry<{ name: string; n: number }>("connector");
  r.register({ name: "b", n: 2 });
  r.register({ name: "a", n: 1 });
  expect(r.get("a").n).toBe(1);
  expect(r.names()).toEqual(["a", "b"]);
});

test("duplicate name throws", () => {
  const r = createRegistry<{ name: string }>("connector");
  r.register({ name: "a" });
  expect(() => r.register({ name: "a" })).toThrow('connector "a" is already registered');
});

test("unknown name lists the registered ones", () => {
  const r = createRegistry<{ name: string }>("connector");
  expect(() => r.get("x")).toThrow('Unknown connector "x". Registered: none.');
  r.register({ name: "b" });
  r.register({ name: "a" });
  expect(() => r.get("x")).toThrow('Unknown connector "x". Registered: a, b.');
});
