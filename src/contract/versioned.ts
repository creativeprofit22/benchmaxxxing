// Every saved file is stamped {kind, schema}; readers upgrade old schemas step by step.

export type Stamped<T> = { kind: string; schema: number; data: T };

export function stamp<T>(kind: string, data: T, schema: number): Stamped<T> {
  return { kind, schema, data };
}

export type ReadOptions = {
  kind: string;
  current: number;
  // upgrades[n] turns schema n data into schema n + 1 data.
  upgrades: Readonly<Record<number, (data: unknown) => unknown>>;
  file: string;
};

export function readVersioned<T>(json: unknown, opts: ReadOptions): T {
  const { kind, current, upgrades, file } = opts;
  let value = json;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error(`${file} is not valid JSON, expected a ${kind} file`);
    }
  }
  if (typeof value !== "object" || value === null || !("kind" in value) || !("schema" in value)) {
    throw new Error(`${file} has no {kind, schema} stamp, expected a ${kind} file`);
  }
  const v = value as { kind: unknown; schema: unknown; data?: unknown };
  if (v.kind !== kind) {
    throw new Error(`${file} is a ${String(v.kind)} file, expected ${kind}`);
  }
  const schema = v.schema;
  if (typeof schema !== "number" || !Number.isInteger(schema) || schema < 1) {
    throw new Error(`${file} has unknown schema ${String(schema)}, expected a whole number from 1`);
  }
  if (schema > current) {
    throw new Error(
      `${file} is schema ${schema}, this version reads up to ${current}; update benchmaxxxing`,
    );
  }
  if (!("data" in v)) {
    throw new Error(`${file} is a ${kind} file (schema ${schema}) with no "data" field`);
  }
  let data = v.data;
  for (let n = schema; n < current; n++) {
    const up = upgrades[n];
    if (!up)
      throw new Error(`${file} is schema ${schema}, but no upgrade from ${n} to ${n + 1} exists`);
    data = up(data);
  }
  return data as T;
}
