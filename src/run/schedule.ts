// Run order, ported from the bench kit. Candidates rotate through every position
// (Latin-square style over a seeded base order) so warm caches, thermal drift and
// background load hit every candidate equally; item order is shuffled per repeat.
import { makeRng, seedFrom, shuffle } from "../core/rng.ts";

export type Slot = {
  index: number;
  phase: "warmup" | "measure";
  repeat: number;
  item: string;
  candidate: string;
  position: number;
};

export function buildSchedule({
  candidates,
  items,
  repeats,
  warmupRepeats = 0,
  seed,
}: {
  candidates: readonly string[];
  items: readonly string[];
  repeats: number;
  warmupRepeats?: number;
  seed: number;
}): Slot[] {
  if (candidates.length === 0 || items.length === 0) return [];
  const base = shuffle(candidates, makeRng(seedFrom(`${seed}:order`)));
  const n = base.length;
  const slots: Slot[] = [];
  const total = warmupRepeats + repeats;
  for (let r = 0; r < total; r++) {
    const phase = r < warmupRepeats ? "warmup" : "measure";
    const repeat = phase === "warmup" ? r : r - warmupRepeats;
    const itemOrder = shuffle(items, makeRng(seedFrom(`${seed}:items:${r}`)));
    itemOrder.forEach((item, itemIndex) => {
      const offset = (r + itemIndex) % n;
      for (let p = 0; p < n; p++) {
        slots.push({
          index: slots.length,
          phase,
          repeat,
          item,
          candidate: base[(p + offset) % n] as string,
          position: p,
        });
      }
    });
  }
  return slots;
}

// How often each candidate ran in each position (balance check); warmups are left out.
export function positionCounts(slots: readonly Slot[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const s of slots) {
    if (s.phase !== "measure") continue;
    const row = (out[s.candidate] ??= []);
    row[s.position] = (row[s.position] ?? 0) + 1;
  }
  return out;
}
