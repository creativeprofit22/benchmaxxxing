// Windows process-tree readings through kernel32 (bun:ffi, built in). Loaded only on win32.
// Loaded only on x64 (struct offsets are for 64-bit Windows); elsewhere memory and CPU are unknown
// (null). On x64, callers fall back to direct-child readings if the job can't be set up.
import { dlopen, FFIType, type Pointer } from "bun:ffi";

const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const JOB_BASIC_ACCOUNTING = 1;
const JOB_BASIC_PROCESS_ID_LIST = 3;
const MEMORY_COUNTERS_SIZE = 72;
const MAX_LISTED = 256;

const { ptr, u32, i32, bool } = FFIType;

function load() {
  return dlopen("kernel32.dll", {
    CreateJobObjectW: { args: [ptr, ptr], returns: ptr },
    OpenProcess: { args: [u32, i32, u32], returns: ptr },
    AssignProcessToJobObject: { args: [ptr, ptr], returns: bool },
    QueryInformationJobObject: { args: [ptr, i32, ptr, u32, ptr], returns: bool },
    K32GetProcessMemoryInfo: { args: [ptr, ptr, u32], returns: bool },
    GetProcessTimes: { args: [ptr, ptr, ptr, ptr, ptr], returns: bool },
    CloseHandle: { args: [ptr], returns: bool },
  }).symbols;
}

let lib: ReturnType<typeof load> | null | undefined;
function kernel32(): ReturnType<typeof load> | null {
  if (lib !== undefined) return lib;
  try {
    lib = process.platform === "win32" && process.arch === "x64" ? load() : null;
  } catch {
    lib = null;
  }
  return lib;
}

export type Handle = Pointer;
export type MemoryInfo = { workingSet: number; peakWorkingSet: number };

// Windows counts CPU time in 100 ns units.
const ticksToMs = (ticks: bigint): number => Number(ticks) / 10_000;

export function available(): boolean {
  return kernel32() !== null;
}

export function openProcess(pid: number, forJob = false): Handle | null {
  const k = kernel32();
  if (!k) return null;
  const access =
    PROCESS_QUERY_LIMITED_INFORMATION | (forJob ? PROCESS_SET_QUOTA | PROCESS_TERMINATE : 0);
  return (k.OpenProcess(access, 0, pid) as Handle | null) || null;
}

export function closeHandle(h: Handle | null): void {
  if (h) kernel32()?.CloseHandle(h);
}

export function createJob(): Handle | null {
  return (kernel32()?.CreateJobObjectW(null, null) as Handle | null | undefined) || null;
}

export function assignToJob(job: Handle, process: Handle): boolean {
  return kernel32()?.AssignProcessToJobObject(job, process) ?? false;
}

export function jobCpuMs(job: Handle): number | null {
  const k = kernel32();
  if (!k) return null;
  const buf = new BigInt64Array(6);
  if (!k.QueryInformationJobObject(job, JOB_BASIC_ACCOUNTING, buf, buf.byteLength, null)) {
    return null;
  }
  return ticksToMs(buf[0]! + buf[1]!);
}

// Live process ids in the job; processes that already exited are not listed.
export function jobProcessIds(job: Handle): number[] {
  const k = kernel32();
  if (!k) return [];
  const buf = new BigUint64Array(1 + MAX_LISTED);
  if (!k.QueryInformationJobObject(job, JOB_BASIC_PROCESS_ID_LIST, buf, buf.byteLength, null)) {
    return [];
  }
  const listed = Number(buf[0]! >> 32n);
  return Array.from(buf.subarray(1, 1 + listed), Number);
}

export function memoryInfo(h: Handle): MemoryInfo | null {
  const k = kernel32();
  if (!k) return null;
  const buf = new BigUint64Array(MEMORY_COUNTERS_SIZE / 8);
  new Uint32Array(buf.buffer)[0] = MEMORY_COUNTERS_SIZE;
  if (!k.K32GetProcessMemoryInfo(h, buf, MEMORY_COUNTERS_SIZE)) return null;
  return { peakWorkingSet: Number(buf[1]!), workingSet: Number(buf[2]!) };
}

export function processCpuMs(h: Handle): number | null {
  const k = kernel32();
  if (!k) return null;
  const t = new BigInt64Array(4);
  const ok = k.GetProcessTimes(
    h,
    t.subarray(0, 1),
    t.subarray(1, 2),
    t.subarray(2, 3),
    t.subarray(3, 4),
  );
  return ok ? ticksToMs(t[2]! + t[3]!) : null;
}
