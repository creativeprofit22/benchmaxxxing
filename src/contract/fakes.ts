// Deterministic fakes of the contract types, for other layers' tests. Never start processes.
import type {
  Candidate,
  Connector,
  LoadSampler,
  ProcessOptions,
  ProcessResult,
  ProcessRunner,
  SlotResult,
  Task,
} from "./types.ts";

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type ProcessCall = { cmd: string[]; opts?: ProcessOptions };
export type FakeProcessRunner = ProcessRunner & { calls: ProcessCall[] };

export function fakeProcessRunner(
  script: readonly ProcessResult[] | ((cmd: string[], opts?: ProcessOptions) => ProcessResult),
): FakeProcessRunner {
  const calls: ProcessCall[] = [];
  let next = 0;
  return {
    calls,
    async run(cmd, opts) {
      calls.push(opts === undefined ? { cmd } : { cmd, opts });
      if (typeof script === "function") return script(cmd, opts);
      const result = script[next++];
      if (result === undefined) {
        throw new Error(
          `fakeProcessRunner: script has ${script.length} result(s) but call ${next} ran ${cmd.join(" ")}`,
        );
      }
      return result;
    },
  };
}

export function fakeLoadSampler(
  opts: { script: readonly number[] } | { seed: number },
): LoadSampler {
  if ("script" in opts) {
    if (opts.script.length === 0) throw new Error("fakeLoadSampler: script is empty");
    let i = 0;
    return { sample: async () => opts.script[i++ % opts.script.length]! };
  }
  const rand = mulberry32(opts.seed);
  return { sample: async () => Math.round(rand() * 1000) / 10 };
}

export type ScriptedSlot = { pass: boolean; tokens: number; files?: string[] };

export function fakeConnector(
  opts: { name: string; script: readonly ScriptedSlot[] } | { name: string; seed: number },
): Connector & { calls: { candidate: Candidate; task: Task }[] } {
  const calls: { candidate: Candidate; task: Task }[] = [];
  let next = 0;
  const rand = "seed" in opts ? mulberry32(opts.seed) : undefined;
  return {
    name: opts.name,
    calls,
    async runTask(candidate, task): Promise<SlotResult> {
      calls.push({ candidate, task });
      let slot: ScriptedSlot;
      if (rand) {
        slot = {
          pass: rand() < 0.5,
          tokens: 100 + Math.floor(rand() * 900),
          files: [`${task.id}.txt`],
        };
      } else {
        const script = (opts as { script: readonly ScriptedSlot[] }).script;
        const s = script[next++];
        if (s === undefined) {
          throw new Error(
            `fakeConnector ${opts.name}: script has ${script.length} result(s), call ${next} is past the end`,
          );
        }
        slot = s;
      }
      return {
        candidateId: candidate.id,
        taskId: task.id,
        pass: slot.pass,
        tokens: slot.tokens,
        files: [...(slot.files ?? [])],
      };
    },
  };
}
