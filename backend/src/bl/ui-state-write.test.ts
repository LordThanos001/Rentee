import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StateTree } from '../../vendor/agent-library/state/state-tree.ts';
import { InMemoryStateBackend } from '../../vendor/agent-library/state/in-memory-state-backend.ts';
import { writeUiState, type UiStateWriteNode } from './ui-state-write.ts';
import { mergeSeedIntoUiState } from './tools/impl/render-surface.helpers.ts';
import { applyUiStateUpdate } from '../ws/handle-state-update.ts';

test('a render seed reads visitor values after a pending browser write finishes', async () => {
  const persisted = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const initial = { surfaces: { booking: { email: 'old@example.com' } } };
  const entered = { surfaces: { booking: { email: 'visitor@example.com' } } };
  const node: UiStateWriteNode = {
    data: initial,
    async load() {},
    async set(value) {
      if (value === entered) {
        started.resolve();
        await persisted.promise;
      }
      this.data = value;
    },
  };
  const tree = { sessions: { get: () => ({ uiState: node }) } };
  const visitor = applyUiStateUpdate(tree, 'session', entered);
  await started.promise;
  const render = writeUiState(node, (current) =>
    mergeSeedIntoUiState(current, 'booking', { '/appContext': { locale: 'en' }, email: 'model' }),
  );
  persisted.resolve();
  await Promise.all([visitor, render]);
  assert.deepStrictEqual(node.data, { ...entered, appContext: { locale: 'en' } });
});

test('a failed write rejects its caller without blocking the next write', async () => {
  const node: UiStateWriteNode = {
    data: null,
    async load() {},
    async set(value) {
      if (value.fail) {
        throw new Error('Persistence unavailable');
      }
      this.data = value;
    },
  };
  const failed = writeUiState(node, () => ({ fail: true }));
  const recovered = writeUiState(node, (current) => ({ previous: current, saved: true }));
  await assert.rejects(failed, /Persistence unavailable/);
  await recovered;
  assert.deepStrictEqual(node.data, { previous: null, saved: true });
});

test('a browser write queued after a render wins, without blocking a different session', async () => {
  const persisted = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const first: UiStateWriteNode = {
    data: null,
    async load() {},
    async set(value) {
      started.resolve();
      await persisted.promise;
      this.data = value;
    },
  };
  const second: UiStateWriteNode = {
    data: null,
    async load() {},
    async set(value) {
      this.data = value;
    },
  };
  const tree = { sessions: { get: () => ({ uiState: first }) } };
  const render = writeUiState(first, (current) =>
    mergeSeedIntoUiState(current, 'booking', { email: 'default@example.com' }),
  );
  await started.promise;
  const entered = { surfaces: { booking: { email: 'visitor@example.com' } } };
  const visitor = applyUiStateUpdate(tree, 'session', entered);
  try {
    await writeUiState(second, () => ({ independent: true }));
    assert.deepStrictEqual(second.data, { independent: true });
    assert.strictEqual(first.data, null);
  } finally {
    persisted.resolve();
  }
  await Promise.all([render, visitor]);
  assert.deepStrictEqual(first.data, entered);
});

test('retained hidden values survive recreation of the state client on the same backend', async () => {
  const backend = new InMemoryStateBackend();
  const first = new StateTree(backend);
  const entered = { surfaces: { booking: { email: 'visitor@example.com', consent: false } } };
  await applyUiStateUpdate(first, 'session', entered);
  await writeUiState(first.sessions.get('session').uiState, (current) =>
    mergeSeedIntoUiState(current, 'booking', { '/appContext': { locale: 'de' }, consent: true }),
  );
  const recreated = new StateTree(backend);
  await recreated.sessions.get('session').uiState.load();
  assert.deepStrictEqual(recreated.sessions.get('session').uiState.data, {
    ...entered,
    appContext: { locale: 'de' },
  });
});
