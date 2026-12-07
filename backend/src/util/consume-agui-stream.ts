/**
 * Drains the native AG-UI event stream from a run and broadcasts each event to
 * connected clients on the `agui` channel, in parallel with `consumeContentStream`.
 * Each frame carries the run's `responseId`, which the client's stream FSM uses to gate
 * terminal signals. The stream is self-terminating (its own RUN_FINISHED / RUN_ERROR
 * event is the terminal signal). Unexpected iterator termination is a stream
 * failure, never evidence that the work completed.
 */

import type { AgentSession } from '../ws/agent-session';
import { AGUI_STREAM_METHOD, type AguiFrame } from '../../../shared/ws-protocol.ts';
import { aguiEvent, type AguiEvent } from '../bl/agent/agent-library.ts';
import { formatServerMessage, serverMessages } from '../services/server-localization-messages.ts';
import { log } from './logger.ts';

type AguiSession = Pick<
  AgentSession,
  'sessionKey' | 'broadcast' | 'recordA2uiEvent' | 'pendingSurfaceCleanup'
>;

export async function consumeAguiStream(
  session: AguiSession,
  stream: AsyncIterable<AguiEvent>,
  responseId: string,
): Promise<void> {
  let receivedTerminal = false;
  try {
    for await (const event of stream) {
      if (event.type === 'RUN_FINISHED' || event.type === 'RUN_ERROR') {
        receivedTerminal = true;
        discardUnfinishedPreviews(session, responseId);
      }
      const frame: AguiFrame<AguiEvent> = { responseId, event };
      session.broadcast({ method: AGUI_STREAM_METHOD, params: frame });
      session.recordA2uiEvent(event, responseId);
      if (event.type === 'RUN_FINISHED' || event.type === 'RUN_ERROR') {
        break;
      }
    }
  } catch (error) {
    log('error', {
      event: 'agui-stream.error',
      sessionKey: session.sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    discardUnfinishedPreviews(session, responseId);
    if (!receivedTerminal) {
      const event = aguiEvent.runError(
        formatServerMessage(undefined, serverMessages.requestFailed),
      );
      session.broadcast({ method: AGUI_STREAM_METHOD, params: { responseId, event } });
    }
  }
}

function discardUnfinishedPreviews(session: AguiSession, responseId: string): void {
  for (const cleanup of session.pendingSurfaceCleanup(responseId)) {
    const event = aguiEvent.custom(cleanup.name, cleanup.value);
    session.recordA2uiEvent(event, responseId);
    session.broadcast({ method: AGUI_STREAM_METHOD, params: { responseId, event } });
  }
}
