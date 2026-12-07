import { expect, test } from "bun:test";
import { bunProcessRunner } from "./process.ts";

test("runs a process, passing stdin and env, and collects output and exit code", async () => {
  const script =
    "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{console.log(s+process.env.X);console.error('err');process.exit(3)})";
  const r = await bunProcessRunner.run([process.execPath, "-e", script], {
    stdin: "in-",
    env: { X: "env" },
  });
  expect(r).toEqual({ code: 3, stdout: "in-env\n", stderr: "err\n" });
});
