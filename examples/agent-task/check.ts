// The sample task's own check: passes only when answer.txt says "ok".
import { readFileSync } from "node:fs";

const text = readFileSync("answer.txt", "utf8").trim();
if (text !== "ok") {
  console.error(`answer.txt says "${text}", expected "ok"`);
  process.exit(1);
}
console.log("answer.txt is ok");
