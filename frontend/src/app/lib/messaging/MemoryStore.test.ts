import { beforeEach, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { MemoryStore } from './MemoryStore.ts';
import { resolveSignalToolUpdate, MEMORY_BANK_TOOL_NAME } from './signal-tool-payload.ts';

let storage: Map<string, string>;
beforeEach(() => {
  storage = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  });
});
function makeStore(visitorId = 'visitor-a', agentId = 'agent-1') {
  const store = new MemoryStore();
  store.initialize(agentId, visitorId);
  return store;
}

test('new context is available after a fresh store initializes in the same scope', () => {
  const store = makeStore();
  assert.equal(store.add('Call me Eugene'), true);
  assert.deepEqual(makeStore().getAll(), store.getAll());
});

test('correction keeps the identity and forget survives reload', () => {
  const store = makeStore();
  store.add('This trip is to Japan', 100);
  const id = store.getAll()[0].id;
  assert.equal(
    store.apply({ operation: 'upsert', id, summary: 'This trip is to Peru' }, 200),
    true,
  );
  assert.deepEqual(makeStore().getAll(), [{ id, summary: 'This trip is to Peru', timestamp: 200 }]);
  store.remove(id);
  assert.deepEqual(makeStore().getAll(), []);
  assert.equal(store.apply({ operation: 'upsert', id, summary: 'stale correction' }), false);
});

test('clear and repeated remove are idempotent', () => {
  const store = makeStore();
  store.add('quiet places');
  const id = store.getAll()[0].id;
  assert.equal(store.remove(id), true);
  assert.equal(store.remove(id), true);
  store.add('new preference');
  assert.equal(store.clear(), true);
  assert.deepEqual(makeStore().getAll(), []);
});

test('normalized duplicates stay one fact; a correction can merge another identical fact', () => {
  const store = makeStore();
  store.add('Quiet places', 100);
  const id = store.getAll()[0].id;
  store.add(' quiet   PLACES ', 200);
  assert.equal(store.count, 1);
  assert.equal(store.getAll()[0].id, id);
  store.add('Other preference');
  store.apply({ operation: 'upsert', id, summary: 'Other preference' }, 300);
  assert.deepEqual(store.getAll(), [{ id, summary: 'Other preference', timestamp: 300 }]);
});

test('capacity retains existing facts, allowing amendment rather than silent eviction', () => {
  const store = makeStore();
  for (let i = 0; i < 15; i++) assert.equal(store.add(`fact-${i}`, i), true);
  assert.equal(store.add('overflow'), false);
  const first = store.getAll()[0];
  assert.equal(store.apply({ operation: 'upsert', id: first.id, summary: 'consolidated' }), true);
  assert.equal(makeStore().count, 15);
  assert.equal(makeStore().getById(first.id)?.summary, 'consolidated');
});

test('agent and visitor identities partition notes and initialize resets the old bank', () => {
  const store = makeStore();
  store.add('private preference');
  assert.equal(makeStore('visitor-b').count, 0);
  assert.equal(makeStore('visitor-a', 'agent-2').count, 0);
  store.initialize('agent-1', 'visitor-b');
  assert.equal(store.count, 0);
  store.initialize('agent-1', 'visitor-a');
  assert.equal(store.count, 1);
});

test('unscoped legacy notes are retained on disk but not attributed to a visitor', () => {
  const legacy = JSON.stringify([{ id: 'old', summary: 'unknown owner', timestamp: 1 }]);
  storage.set('agentplace_memory_bank_agent-1', legacy);
  assert.deepEqual(makeStore().getAll(), []);
  assert.equal(storage.get('agentplace_memory_bank_agent-1'), legacy);
});

test('corrupt or malformed stored notes do not enter context', () => {
  const key = 'agentplace_memory_bank_v2_agent-1_visitor-a';
  storage.set(key, '{invalid');
  assert.equal(makeStore().count, 0);
  storage.set(
    key,
    JSON.stringify([
      null,
      1,
      {},
      { id: 'bad', summary: 5, timestamp: 1 },
      { id: 'ok', summary: 'valid', timestamp: 1 },
      { id: 'ok', summary: 'duplicate id', timestamp: 2 },
    ]),
  );
  assert.deepEqual(makeStore().getAll(), [{ id: 'ok', summary: 'valid', timestamp: 1 }]);
});

test('storage failure returns failure and does not pretend the update is durable', () => {
  const store = makeStore();
  store.add('existing');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
    },
  });
  assert.equal(store.add('unsaved'), false);
  assert.equal(store.persistenceAvailable, false);
  assert.equal(store.count, 1);
  assert.equal(makeStore().count, 0);
});

test('uninitialized or unidentified contexts cannot receive writes', () => {
  const store = new MemoryStore();
  assert.equal(store.add('fact'), false);
  store.initialize('agent-1', '');
  assert.equal(store.add('fact'), false);
});

test('a repeated typed signal cannot resurrect a fact after forgetting', () => {
  const store = makeStore();
  store.apply({ operation: 'upsert', summary: 'quiet places' }, 1, 'tool-output-1');
  store.clear();
  store.apply({ operation: 'upsert', summary: 'quiet places' }, 2, 'tool-output-1');
  assert.deepEqual(store.getAll(), []);
});

test('typed signal operations use the same store as browser voice', () => {
  const store = makeStore();
  const received = resolveSignalToolUpdate(
    MEMORY_BANK_TOOL_NAME,
    { summary: 'quiet places' },
    'tool',
  );
  assert.ok(received?.kind === 'memory');
  store.apply(received.update);
  const id = store.getAll()[0].id;
  const correction = resolveSignalToolUpdate(
    MEMORY_BANK_TOOL_NAME,
    { operation: 'upsert', id, summary: 'lively places' },
    'tool',
  );
  assert.ok(correction?.kind === 'memory');
  store.apply(correction.update);
  assert.equal(makeStore().getById(id)?.summary, 'lively places');
  assert.equal(
    resolveSignalToolUpdate(MEMORY_BANK_TOOL_NAME, { operation: 'remove' }, 'tool'),
    null,
  );
});
