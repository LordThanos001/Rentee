import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionManager } from '../../vendor/agent-library/sessions/session-manager.ts';
import { InMemoryStateBackend } from '../../vendor/agent-library/state/in-memory-state-backend.ts';
import { StateTree } from '../../vendor/agent-library/state/state-tree.ts';
import { deleteRuntimeSession } from './session-deletion.ts';

/** Deletes the exact path only, as the hosted state service does. */
class ExactPathStateBackend extends InMemoryStateBackend {
  #deleted = new Set<string>();

  override async get<T>(path: string): Promise<T | null> {
    if (this.#deleted.has(path)) {
      return null;
    }
    return super.get<T>(path);
  }

  override async set<T>(path: string, value: T): Promise<void> {
    this.#deleted.delete(path);
    await super.set(path, value);
  }

  override async delete(path: string): Promise<void> {
    this.#deleted.add(path);
  }
}

test('deleting a session removes its uiState', async () => {
  const backend = new ExactPathStateBackend();
  const state = new StateTree(backend);
  const sessions = new SessionManager(state);
  await sessions.getOrCreate('visitor-1', 'web');
  await state.set('/sessions/visitor-1/uiState', { surfaces: { booking: { email: 'a@b.c' } } });

  await deleteRuntimeSession(sessions, state, 'visitor-1');

  assert.equal(await backend.get('/sessions/visitor-1/uiState'), null);
});

test('deleting a session leaves other sessions untouched', async () => {
  const backend = new ExactPathStateBackend();
  const state = new StateTree(backend);
  const sessions = new SessionManager(state);
  await state.set('/sessions/visitor-2/uiState', { kept: true });

  await deleteRuntimeSession(sessions, state, 'visitor-1');

  assert.deepStrictEqual(await backend.get('/sessions/visitor-2/uiState'), { kept: true });
});
