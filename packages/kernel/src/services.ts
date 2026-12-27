/** Typed service key. The type parameter ties `provide` and `get` together. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export interface Token<T> {
  readonly name: string;
  readonly symbol: symbol;
}

/**
 * Tokens are keyed by name, so a plugin installed with its own copy of an `@oneagento/*` package
 * still finds the host's services (ADR 0020). Names must be unique; a test checks they are.
 */
export function token<T>(name: string): Token<T> {
  return { name, symbol: Symbol.for(`agento.service:${name}`) };
}

export class ServiceNotFoundError extends Error {
  constructor(name: string) {
    super(`service '${name}' is not provided`);
    this.name = 'ServiceNotFoundError';
  }
}

/**
 * Minimal container: singletons created lazily on first use. Services are looked up by
 * token, so plugins depend on interfaces and never on each other's internals.
 */
export class ServiceContainer {
  private readonly factories = new Map<symbol, { name: string; factory: (c: ServiceContainer) => unknown }>();
  private readonly instances = new Map<symbol, unknown>();
  private readonly resolving = new Set<symbol>();

  provide<T>(t: Token<T>, factory: (c: ServiceContainer) => T): void {
    this.factories.set(t.symbol, { name: t.name, factory });
    this.instances.delete(t.symbol);
  }

  provideValue<T>(t: Token<T>, value: T): void {
    this.provide(t, () => value);
  }

  has<T>(t: Token<T>): boolean {
    return this.factories.has(t.symbol);
  }

  get<T>(t: Token<T>): T {
    if (this.instances.has(t.symbol)) return this.instances.get(t.symbol) as T;
    const entry = this.factories.get(t.symbol);
    if (!entry) throw new ServiceNotFoundError(t.name);
    if (this.resolving.has(t.symbol)) throw new Error(`circular dependency while resolving service '${t.name}'`);
    this.resolving.add(t.symbol);
    try {
      const instance = entry.factory(this) as T;
      this.instances.set(t.symbol, instance);
      return instance;
    } finally {
      this.resolving.delete(t.symbol);
    }
  }

  tryGet<T>(t: Token<T>): T | undefined {
    return this.has(t) ? this.get(t) : undefined;
  }
}
