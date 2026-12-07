import { parseEmbedMessage } from '../application-types/assistant-embed.ts';
import type {
  EmbedCommand,
  EmbedEvent,
  EmbedMessage,
  EmbedReceipt,
} from '../application-types/assistant-embed.ts';

/** One port lifetime. Commands are never replayed into a replacement conversation. */
export class EmbedPeer {
  #port: MessagePort;
  #closed = false;
  #pending = new Map<
    string,
    {
      resolve: (result?: EmbedReceipt) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  #handle: (command: EmbedCommand) => Promise<EmbedReceipt | undefined>;
  #onEvent: (event: EmbedEvent) => void;
  #inflight = new Map<string, Promise<EmbedMessage>>();

  constructor(
    port: MessagePort,
    options: {
      handle?: (command: EmbedCommand) => Promise<EmbedReceipt | undefined>;
      onEvent: (event: EmbedEvent) => void;
    },
  ) {
    this.#port = port;
    this.#handle =
      options.handle ?? (() => Promise.reject(new Error('Commands are not accepted by the host')));
    this.#onEvent = options.onEvent;
    port.onmessage = (event: MessageEvent<unknown>) => {
      let message: EmbedMessage;
      try {
        message = parseEmbedMessage(event.data);
      } catch {
        return;
      }
      if (this.#closed) {
        return;
      }
      if (message.kind === 'event') {
        this.#onEvent(message.event);
      }
      if (message.kind === 'result') {
        const pending = this.#pending.get(message.id);
        if (!pending) {
          return;
        }
        clearTimeout(pending.timer);
        this.#pending.delete(message.id);
        if (message.ok) {
          pending.resolve(message.result);
        } else {
          pending.reject(new Error(message.error));
        }
      }
      if (message.kind === 'call') {
        const { id, command } = message;
        let result = this.#inflight.get(id);
        if (!result) {
          result = Promise.resolve()
            .then(() => this.#handle(command))
            .then(
              (result): EmbedMessage => ({ kind: 'result', id, ok: true, result }),
              (error: unknown): EmbedMessage => ({
                kind: 'result',
                id,
                ok: false,
                error:
                  error instanceof Error
                    ? error.message.slice(0, 1000)
                    : 'Assistant request failed',
              }),
            );
          this.#inflight.set(id, result);
          if (this.#inflight.size > 256) {
            this.#inflight.delete(this.#inflight.keys().next().value ?? '');
          }
        }
        void result.then((reply) => {
          if (!this.#closed) {
            port.postMessage(reply);
          }
        });
      }
    };
    port.start();
  }

  call(command: EmbedCommand, timeout = 30_000): Promise<EmbedReceipt | undefined> {
    if (this.#closed) {
      return Promise.reject(new Error('Assistant has been destroyed'));
    }
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new Error(
            command.type === 'sendMessage'
              ? 'Message admission could not be confirmed. The agent may still be working; do not automatically resend.'
              : 'Assistant did not respond in time',
          ),
        );
      }, timeout);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#port.postMessage({ kind: 'call', id, command } satisfies EmbedMessage);
      } catch (error: unknown) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error instanceof Error ? error : new Error('Unable to send assistant command'));
      }
    });
  }

  emit(event: EmbedEvent) {
    if (!this.#closed) {
      this.#port.postMessage({ kind: 'event', event } satisfies EmbedMessage);
    }
  }

  destroy() {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Assistant has been destroyed'));
    }
    this.#pending.clear();
    this.#inflight.clear();
    this.#port.close();
  }
}
