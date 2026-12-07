/**
 * Per-instance TTL + LRU cache with optional negative caching. TTL bounds
 * staleness; LRU bounds memory in long-running processes.
 */
export interface TtlLruCacheOptions {
  /** Hard cap on entry count. Default 5_000. `Infinity` disables. */
  maxEntries?: number;
  /** Default `Infinity` — positive entries live until LRU eviction. */
  positiveTtlMs?: number;
  /** Default `0` — negative caching disabled. */
  negativeTtlMs?: number;
}

interface PositiveEntry<V> {
  value: V;
  storedAt: number;
}

export class TtlLruCache<K, V> {
  readonly #maxEntries: number;
  readonly #positiveTtlMs: number;
  readonly #negativeTtlMs: number;

  // Insertion order = LRU; move-to-end on access.
  readonly #positive = new Map<K, PositiveEntry<V>>();
  readonly #negative = new Map<K, number>();

  constructor(opts: TtlLruCacheOptions = {}) {
    this.#maxEntries = opts.maxEntries ?? 5_000;
    this.#positiveTtlMs = opts.positiveTtlMs ?? Number.POSITIVE_INFINITY;
    this.#negativeTtlMs = opts.negativeTtlMs ?? 0;
  }

  get(key: K): V | undefined {
    const entry = this.#positive.get(key);
    if (!entry) {
      return undefined;
    }
    if (this.#isExpired(entry.storedAt, this.#positiveTtlMs)) {
      this.#positive.delete(key);
      return undefined;
    }
    this.#positive.delete(key);
    this.#positive.set(key, entry);
    return entry.value;
  }

  isKnownAbsent(key: K): boolean {
    if (this.#negativeTtlMs <= 0) {
      return false;
    }
    const negAt = this.#negative.get(key);
    if (negAt === undefined) {
      return false;
    }
    if (this.#isExpired(negAt, this.#negativeTtlMs)) {
      this.#negative.delete(key);
      return false;
    }
    return true;
  }

  set(key: K, value: V): void {
    this.#negative.delete(key);
    if (this.#positive.size >= this.#maxEntries && !this.#positive.has(key)) {
      const victim = this.#positive.keys().next().value;
      if (victim !== undefined) {
        this.#positive.delete(victim);
      }
    }
    this.#positive.delete(key);
    this.#positive.set(key, { value, storedAt: Date.now() });
  }

  setAbsent(key: K): void {
    if (this.#negativeTtlMs <= 0) {
      return;
    }
    this.#positive.delete(key);
    this.#negative.set(key, Date.now());
  }

  delete(key: K): void {
    this.#positive.delete(key);
    this.#negative.delete(key);
  }

  clear(): void {
    this.#positive.clear();
    this.#negative.clear();
  }

  get size(): { positive: number; negative: number } {
    return { positive: this.#positive.size, negative: this.#negative.size };
  }

  #isExpired(storedAt: number, ttlMs: number): boolean {
    if (ttlMs === Number.POSITIVE_INFINITY) {
      return false;
    }
    return Date.now() - storedAt >= ttlMs;
  }
}
