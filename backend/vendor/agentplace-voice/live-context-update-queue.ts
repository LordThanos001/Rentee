import { liveContextChunks } from './openai-live-session.ts';

export interface LiveContextUpdate {
  channel: 'thinking' | 'commentary' | 'instructions';
  text: string;
  delegationId: string | null;
  /** Unsent updates for the same task replace one another; in-flight appends cannot be recalled. */
  key?: string;
  /** Ordered public-output suffix; concatenate rather than replace pending text. */
  incremental?: boolean;
  isCurrent?: () => boolean;
}

interface PendingUpdate {
  update: LiveContextUpdate;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

/** Coalesces context ingestion, independently of speech playback. Continuous mode
 * sends ordered native chunks without waiting for previous ingestion acknowledgments. */
export class LiveContextUpdateQueue {
  #append: (update: LiveContextUpdate) => Promise<void>;
  #pending: PendingUpdate[] = [];
  #running = false;
  #closed = false;
  readonly #continuous: boolean;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #inFlightBytes = 0;

  constructor(
    append: (update: LiveContextUpdate) => Promise<void>,
    options: { continuous?: boolean } = {},
  ) {
    this.#append = append;
    this.#continuous = options.continuous === true;
  }

  enqueue(update: LiveContextUpdate): Promise<void> {
    if (this.#closed || update.isCurrent?.() === false) return Promise.resolve();
    const existing = this.#pending.findLast(
      (item) =>
        update.key !== undefined &&
        item.update.key === update.key &&
        (!this.#continuous ||
          (item.update.channel === update.channel &&
            item.update.delegationId === update.delegationId)) &&
        !!item.update.incremental === !!update.incremental &&
        (!update.incremental || item === this.#pending.at(-1)),
    );
    const next =
      existing && update.incremental
        ? { ...update, text: existing.update.text + update.text }
        : update;
    const bytes =
      this.#inFlightBytes +
      this.#pending.reduce(
        (sum, item) => sum + (item === existing ? 0 : Buffer.byteLength(item.update.text)),
        0,
      ) +
      Buffer.byteLength(next.text);
    if (this.#continuous && bytes > 32 * 1024)
      return Promise.reject(new Error('Voice context is not keeping up.'));
    if (existing) {
      existing.update = next;
      if (this.#continuous && !update.incremental) {
        this.#pending.splice(this.#pending.indexOf(existing), 1);
        this.#pending.push(existing);
      }
      return existing.promise;
    }
    if (this.#pending.length + Number(this.#running) >= 64) {
      return Promise.reject(new Error('Voice context is not keeping up.'));
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.#pending.push({ update, promise, resolve, reject });
    if (this.#continuous) {
      if (update.channel === 'instructions') this.flush();
      else this.#timer ??= setTimeout(() => this.flush(), 200);
    } else if (!this.#running) void this.#drain();
    return promise;
  }

  /** Send pending continuous data now, preserving enqueue order. */
  flush(): void {
    if (!this.#continuous || this.#closed) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    for (const item of this.#pending.splice(0)) {
      if (item.update.isCurrent?.() === false) item.resolve();
      else void this.#sendContinuous(item);
    }
  }

  async #sendContinuous(item: PendingUpdate): Promise<void> {
    const bytes = Buffer.byteLength(item.update.text);
    this.#inFlightBytes += bytes;
    try {
      await Promise.all(
        liveContextChunks(item.update.text).map((text) => this.#append({ ...item.update, text })),
      );
      item.resolve();
    } catch (error) {
      item.reject(error);
      this.close();
    } finally {
      this.#inFlightBytes -= bytes;
    }
  }

  discard(key: string): void {
    this.#pending = this.#pending.filter((item) => {
      if (item.update.key !== key) return true;
      item.resolve();
      return false;
    });
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    for (const item of this.#pending.splice(0)) item.resolve();
  }

  async #drain(): Promise<void> {
    this.#running = true;
    while (!this.#closed) {
      const item = this.#pending.shift();
      if (!item) break;
      try {
        if (item.update.isCurrent?.() !== false) await this.#append(item.update);
        item.resolve();
      } catch (error) {
        item.reject(error);
        this.close();
      }
    }
    this.#running = false;
  }
}
