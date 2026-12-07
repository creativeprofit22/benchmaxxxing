// `bun run test` (fast group) and `bun run test:real` (real group).
import { clearFailures } from "./failed-reporter.ts";
import {
  LAST_FAILED_FILE,
  listTests,
  runBunTests,
  settingsFor,
  type Group,
} from "./test-config.ts";

const group = process.argv[2];
if (group !== "fast" && group !== "real") {
  console.error("usage: bun scripts/run-tests.ts fast|real");
  process.exit(2);
}
clearFailures(LAST_FAILED_FILE);
process.exit(runBunTests(listTests(group as Group), settingsFor(group as Group)));
