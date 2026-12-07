// Plain TS that Node can also strip, so running it with the wrong runtime gives a clear message.
import pkg from "../package.json" with { type: "json" };

const required = pkg.engines.bun.replace(/^>=/, "");

export function isOlder(version: string, minimum: string): boolean {
  const a = version.split(".").map(Number);
  const b = minimum.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

if (import.meta.main || process.argv[1]?.endsWith("bun-guard.ts")) {
  if (typeof Bun === "undefined") {
    console.error("this project runs on Bun: use `bun run <script>` (or `bun <file>.ts`)");
    process.exit(1);
  }
  if (isOlder(Bun.version, required)) {
    console.error(`needs Bun ${required}+, this is ${Bun.version}; run \`bun upgrade\``);
    process.exit(1);
  }
}
