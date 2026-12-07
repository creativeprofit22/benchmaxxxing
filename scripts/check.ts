// Runs every project check; exits 1 if any fails.
import { Glob } from "bun";

const checks: { name: string; cmd: string[] }[] = [
  { name: "oxlint", cmd: [process.execPath, "run", "lint"] },
  { name: "oxfmt --check", cmd: [process.execPath, "run", "format", "--check"] },
];
const checkFiles = [...new Glob("scripts/check-*.ts").scanSync({ cwd: "." })]
  .filter((file) => !file.endsWith(".test.ts"))
  .sort();
for (const file of checkFiles) {
  checks.push({ name: file, cmd: [process.execPath, file] });
}

let failed = 0;
for (const check of checks) {
  console.log(`\n== ${check.name}`);
  const { exitCode } = Bun.spawnSync(check.cmd, { stdio: ["inherit", "inherit", "inherit"] });
  if (exitCode !== 0) {
    failed++;
    console.error(`FAILED: ${check.name} (exit ${exitCode})`);
  }
}
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
