type WatchdogState =
  | { kind: 'idle' }
  | { kind: 'running'; timer: ReturnType<typeof setTimeout>; startedAt: number }
  | { kind: 'paused'; started: boolean }
  | { kind: 'stopped' }
  | { kind: 'timed-out' };

/** The main response's first-content allowance excludes the compaction summary phase. */
export class FirstContentWatchdog {
  #state: WatchdogState = { kind: 'idle' };
  #remaining: number;
  readonly #onTimeout: () => void;
  readonly #signal: AbortSignal;
  readonly #abort = () => this.stop();

  constructor(options: {
    timeoutMs: number | undefined;
    signal: AbortSignal;
    onTimeout: () => void;
  }) {
    this.#remaining = options.timeoutMs ?? 0;
    this.#onTimeout = options.onTimeout;
    this.#signal = options.signal;
    this.#signal.addEventListener('abort', this.#abort, { once: true });
    if (this.#signal.aborted) {
      this.stop();
    }
  }

  get timedOut(): boolean {
    return this.#state.kind === 'timed-out';
  }

  start(): void {
    if (this.#remaining <= 0) {
      return;
    }
    if (this.#state.kind === 'idle') {
      this.#arm();
    } else if (this.#state.kind === 'paused') {
      this.#state = { kind: 'paused', started: true };
    }
  }

  pause(): () => void {
    const state = this.#state;
    if (state.kind !== 'idle' && state.kind !== 'running') {
      return () => {};
    }
    if (state.kind === 'running') {
      clearTimeout(state.timer);
      this.#remaining = Math.max(0, this.#remaining - (performance.now() - state.startedAt));
    }
    this.#state = { kind: 'paused', started: state.kind === 'running' };
    let resumed = false;
    return () => {
      if (resumed) {
        return;
      }
      resumed = true;
      if (this.#state.kind !== 'paused') {
        return;
      }
      if (this.#state.started) {
        this.#arm();
      } else {
        this.#state = { kind: 'idle' };
      }
    };
  }

  stop(): void {
    if (this.#state.kind === 'running') {
      clearTimeout(this.#state.timer);
    }
    if (!this.timedOut) {
      this.#state = { kind: 'stopped' };
    }
    this.#signal.removeEventListener('abort', this.#abort);
  }

  #arm(): void {
    this.#state = {
      kind: 'running',
      startedAt: performance.now(),
      timer: setTimeout(() => {
        this.#state = { kind: 'timed-out' };
        this.#signal.removeEventListener('abort', this.#abort);
        this.#onTimeout();
      }, this.#remaining),
    };
  }
}
