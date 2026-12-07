// Layer contract: the shared types every outer layer implements. Types only.

export type Candidate = {
  id: string;
  connector: string;
  options: Record<string, unknown>;
};

export type Task = { id: string; prompt: string };

export type SlotResult = {
  candidateId: string;
  taskId: string;
  pass: boolean;
  // null means the connector can't tell, not zero / none.
  tokens: number | null;
  files: string[] | null;
};

export type Connector = {
  name: string;
  runTask(candidate: Candidate, task: Task): Promise<SlotResult>;
};

export type ProcessResult = { code: number; stdout: string; stderr: string };

export type ProcessOptions = { cwd?: string; env?: Record<string, string>; stdin?: string };

export type ProcessRunner = {
  run(cmd: string[], opts?: ProcessOptions): Promise<ProcessResult>;
};

// sample() resolves to how busy the CPU is, from 0 to 100.
export type LoadSampler = { sample(): Promise<number> };
