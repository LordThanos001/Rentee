/**
 * Runtime session deletion.
 *
 * A session's durable record lives under `/sessions/<key>`. The session manager removes the
 * session node itself; the runtime also owns the visitor's `uiState` beside it, and the state
 * backend deletes exact paths only, so that node is removed here explicitly. Deleting a session
 * through this function leaves none of its runtime state behind.
 */
import type { StateTree } from '../bl/agent/agent-library.ts';

/** The slice of SessionManager this needs. */
export interface DeletableSessions {
  delete(sessionId: string): Promise<void>;
}

/** Deletes a session and the runtime-owned state nodes stored beside it. */
export async function deleteRuntimeSession(
  sessions: DeletableSessions,
  state: Pick<StateTree, 'sessions'> | null,
  sessionKey: string,
): Promise<void> {
  if (state) {
    await state.sessions.get(sessionKey).uiState.delete();
  }
  await sessions.delete(sessionKey);
}
