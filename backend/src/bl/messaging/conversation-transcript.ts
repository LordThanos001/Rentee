import { isSystemAuthored } from '../../../vendor/agent-library/kernel/utils/message-parts.ts';
import { isRecord } from '../../../vendor/agent-library/util/type-guards.ts';

/**
 * The stored conversation as it was spoken: what visitors wrote and what the agent answered,
 * with the agent's own notes to itself left out. Those notes are stored as user-role messages
 * marked system-authored (a request to continue after a long answer was cut, voice context, a
 * summary of earlier turns), so a reader that trusts the role would show them as visitor text.
 * The session snapshot keeps them, since restoring a session needs the exact stored history.
 */
export function conversationTranscript(history: readonly unknown[]): unknown[] {
  return history.filter(
    (message) => !(isRecord(message) && message.role === 'user' && isSystemAuthored(message)),
  );
}
