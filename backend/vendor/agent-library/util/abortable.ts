/** Preserve owner cancellation and a request's narrower deadline without replacing either. */
export function combineAbortSignals(
  owner: AbortSignal | undefined,
  request: AbortSignal | undefined,
): AbortSignal | undefined {
  if (!owner) return request;
  if (!request || owner === request) return owner;
  return AbortSignal.any([owner, request]);
}

/**
 * Await within the caller's cancellation budget, even when I/O ignores it. A factory is invoked
 * only while the signal is live; late results and rejections are always consumed.
 */
export function abortable<T>(
  operation: Promise<T> | (() => Promise<T>),
  signal: AbortSignal | undefined,
): Promise<T> {
  const pending =
    typeof operation === 'function'
      ? Promise.resolve().then(() => {
          signal?.throwIfAborted();
          return operation();
        })
      : operation;
  if (!signal) return pending;
  let removeListener = () => {};
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    removeListener = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    pending.then(resolve, reject);
    if (signal.aborted) abort();
  }).finally(() => removeListener());
}

/** Cancellation must not wait for another stream event or an uncooperative iterator.return(). */
export async function* abortableStream<T>(
  stream: AsyncIterable<T>,
  signal: AbortSignal | undefined,
): AsyncIterable<T> {
  const iterator = stream[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await abortable(iterator.next(), signal);
      if (next.done) {
        return;
      }
      yield next.value;
    }
  } finally {
    void iterator.return?.().catch(() => undefined);
  }
}
