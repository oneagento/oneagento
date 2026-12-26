/** Typed extension point. The package that owns a kind defines it; any plugin may add to it. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export interface RegistryKind<T> {
  readonly kind: string;
}

export function registryKind<T>(kind: string): RegistryKind<T> {
  return { kind };
}

export interface RegistryEntry<T> {
  name: string;
  value: T;
  owner: string;
}

/** Named items of one kind (LLM providers, channels, tool providers, …). */
export class Registry<T> {
  private readonly items = new Map<string, RegistryEntry<T>>();
  private readonly listeners = new Set<() => void>();
  readonly kind: string;

  constructor(kind: string) {
    this.kind = kind;
  }

  add(name: string, value: T, owner: string): void {
    const existing = this.items.get(name);
    if (existing && existing.owner !== owner) {
      throw new Error(`${this.kind} '${name}' is already registered by plugin '${existing.owner}'`);
    }
    this.items.set(name, { name, value, owner });
    this.notify();
  }

  get(name: string): T | undefined {
    return this.items.get(name)?.value;
  }

  has(name: string): boolean {
    return this.items.has(name);
  }

  names(): string[] {
    return [...this.items.keys()];
  }

  entries(): RegistryEntry<T>[] {
    return [...this.items.values()];
  }

  /** Removes everything a plugin registered; used when that plugin fails. */
  withdraw(owner: string): number {
    let removed = 0;
    for (const [name, entry] of this.items) {
      if (entry.owner === owner) {
        this.items.delete(name);
        removed++;
      }
    }
    if (removed) this.notify();
    return removed;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const l of this.listeners) l();
  }
}

export class RegistryHub {
  private readonly registries = new Map<string, Registry<unknown>>();

  of<T>(kind: RegistryKind<T>): Registry<T> {
    let r = this.registries.get(kind.kind);
    if (!r) {
      r = new Registry<unknown>(kind.kind);
      this.registries.set(kind.kind, r);
    }
    return r as Registry<T>;
  }

  withdrawAll(owner: string): void {
    for (const r of this.registries.values()) r.withdraw(owner);
  }

  kinds(): string[] {
    return [...this.registries.keys()];
  }
}
