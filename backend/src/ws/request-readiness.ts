import { readAttachmentLocale, type AttachmentLocale } from '../../../shared/localization.ts';
import type { SessionPresentationLocale } from '../../../shared/ws-protocol.ts';
import { log } from '../util/logger.ts';

/** Bounds session/language admission without waiting for translation delivery. */
export async function admitSessionLocale<
  TSession extends { presentationLocale: SessionPresentationLocale },
>(params: {
  sessionReady: Promise<TSession>;
  restore: (session: TSession, candidate: AttachmentLocale) => Promise<void>;
  query: URLSearchParams;
  signal: AbortSignal;
  sessionKey: string;
  connectionId: string;
  channel: 'ws' | 'voice';
  timeoutMs?: number;
}): Promise<TSession> {
  const started = Date.now();
  const controller = new AbortController();
  let reason = 'session-failed';
  let candidate: AttachmentLocale | undefined;
  let resolved: TSession | undefined;
  const abort = () => {
    reason = 'disconnected';
    controller.abort(new Error('Connection closed before session admission.'));
  };
  params.signal.addEventListener('abort', abort, { once: true });
  if (params.signal.aborted) {
    abort();
  }
  const timer = setTimeout(() => {
    reason = 'timeout';
    controller.abort(new Error('Session admission timed out.'));
  }, params.timeoutMs ?? 10_000);
  const cancelled = new Promise<never>((_resolve, reject) => {
    if (controller.signal.aborted) {
      reject(controller.signal.reason);
    } else {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
        once: true,
      });
    }
  });
  const operation = async () => {
    const session = await params.sessionReady;
    controller.signal.throwIfAborted();
    reason = 'invalid-locale';
    candidate = readAttachmentLocale(params.query);
    reason = 'commit-failed';
    if (candidate) {
      await params.restore(session, candidate);
    }
    controller.signal.throwIfAborted();
    resolved = session;
    reason = 'ready';
    return session;
  };
  try {
    return await Promise.race([operation(), cancelled]);
  } finally {
    clearTimeout(timer);
    params.signal.removeEventListener('abort', abort);
    log(resolved ? 'info' : 'warn', {
      event: 'localization.admission',
      sessionKey: params.sessionKey,
      connectionId: params.connectionId,
      channel: params.channel,
      source: candidate?.source ?? 'absent',
      reason,
      durationMs: Date.now() - started,
      messageLocale: resolved?.presentationLocale.messageLocale,
      revision: resolved?.presentationLocale.revision,
    });
  }
}

export function bindRequestsToReadyContext<TContext, TRequest, TResponse>(
  register: (handler: (request: TRequest) => Promise<TResponse>) => void,
  contextReady: Promise<TContext>,
  handle: (context: TContext, request: TRequest) => TResponse | Promise<TResponse>,
): Promise<TContext> {
  register(async (request) => handle(await contextReady, request));
  return contextReady;
}
