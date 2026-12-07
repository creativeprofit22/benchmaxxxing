// Things registered by name; an unknown name lists the registered ones.

export type Registry<T extends { name: string }> = {
  register(item: T): void;
  get(name: string): T;
  names(): string[];
};

export function createRegistry<T extends { name: string }>(what: string): Registry<T> {
  const items = new Map<string, T>();
  const names = () => [...items.keys()].sort();
  return {
    register(item) {
      if (items.has(item.name)) throw new Error(`${what} "${item.name}" is already registered`);
      items.set(item.name, item);
    },
    get(name) {
      const item = items.get(name);
      if (!item) {
        const known = names();
        throw new Error(
          `Unknown ${what} "${name}". Registered: ${known.length ? known.join(", ") : "none"}.`,
        );
      }
      return item;
    },
    names,
  };
}
