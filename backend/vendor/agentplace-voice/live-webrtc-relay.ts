import type { LiveStartupMessage } from './openai-live-session.ts';
import type { RealtimeSocket } from './openai-realtime-socket.ts';
import { isRecord } from './util/type-guards.ts';

export interface LiveWebRtcSetup {
  sdp: string;
  instructions: string;
  input: readonly LiveStartupMessage[];
}

export interface LiveWebRtcAttachment {
  sessionId: string;
  sdp: string;
  socket: RealtimeSocket;
}

/** The platform closes a voice session with this code when the owner's credits cannot fund it. */
export const INSUFFICIENT_CREDITS_CLOSE_CODE = 4005;

/** Retryable setup failures guarantee that this attempt did not create a paid session. */
export class LiveWebRtcSetupError extends Error {
  readonly retryable: boolean;
  /** The platform's close code when it refused the setup, such as 4005 for insufficient credits. */
  readonly closeCode: number | undefined;

  constructor(message: string, retryable: boolean, closeCode?: number) {
    super(message);
    this.name = 'LiveWebRtcSetupError';
    this.retryable = retryable;
    this.closeCode = closeCode;
  }
}

/** Trusted runtime-to-platform setup; provider identity and credentials are selected by the platform. */
export async function createRelayedLiveWebRtc(
  socket: RealtimeSocket,
  setup: LiveWebRtcSetup,
  signal: AbortSignal,
): Promise<LiveWebRtcAttachment> {
  const pending: Record<string, unknown>[] = [];
  let receive: ((event: Record<string, unknown>) => void) | undefined;
  const answer = await new Promise<{ sessionId: string; sdp: string }>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => fail(), 20_000);
    const abort = () => fail();
    const fail = (code?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      socket.close();
      reject(new LiveWebRtcSetupError('Voice media setup failed', code === 1013, code));
    };
    socket.onClose(fail);
    socket.onError?.(() => fail());
    signal.addEventListener('abort', abort, { once: true });
    socket.onEvent((event) => {
      if (
        event['type'] === 'live.webrtc.answer' &&
        typeof event['sessionId'] === 'string' &&
        typeof event['sdp'] === 'string' &&
        !settled
      ) {
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve({ sessionId: event['sessionId'], sdp: event['sdp'] });
      } else if (isRecord(event)) {
        if (receive) receive(event);
        else if (pending.length < 128) pending.push(event);
        else socket.close();
      }
    });
    if (signal.aborted) fail();
    else socket.send({ type: 'live.webrtc.create', ...setup });
  });
  if (signal.aborted) {
    socket.close();
    signal.throwIfAborted();
  }
  signal.addEventListener('abort', () => socket.close(), { once: true });
  return {
    ...answer,
    socket: {
      send: (event) => socket.send(event),
      close: () => socket.close(),
      onClose: (handler) => socket.onClose(handler),
      onError: (handler) => socket.onError?.(handler),
      onEvent: (handler) => {
        receive = handler;
        queueMicrotask(() => {
          for (const event of pending.splice(0)) handler(event);
        });
      },
    },
  };
}
