// The real LoadSampler: CPU busy % from the change in os.cpus() times between samples.
import { cpus } from "node:os";
import type { LoadSampler } from "../contract/types.ts";

type Times = { busy: number; total: number };

function readTimes(): Times {
  let busy = 0;
  let total = 0;
  for (const { times } of cpus()) {
    const all = times.user + times.nice + times.sys + times.idle + times.irq;
    total += all;
    busy += all - times.idle;
  }
  return { busy, total };
}

export function osLoadSampler(firstGapMs = 100): LoadSampler {
  let last: Times | undefined;
  return {
    async sample() {
      if (!last) {
        last = readTimes();
        await Bun.sleep(firstGapMs);
      }
      const now = readTimes();
      const total = now.total - last.total;
      const busy = now.busy - last.busy;
      last = now;
      if (total <= 0) return 0;
      return Math.min(100, Math.max(0, (busy / total) * 100));
    },
  };
}
