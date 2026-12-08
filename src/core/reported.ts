// Numbers a measured program reports about itself: a stdout line `BENCH <name>=<number>`.
// The last line for a name wins; lines that don't match exactly are ignored.
export const REPORTED_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const LINE = /^\s*BENCH\s+([A-Za-z][A-Za-z0-9_]*)=(\S+)\s*$/;

export function parseReported(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = LINE.exec(line);
    if (!m) continue;
    const value = Number(m[2]);
    if (m[2] !== "" && Number.isFinite(value)) out[m[1]!] = value;
  }
  return out;
}
