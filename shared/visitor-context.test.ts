import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readVisitorContextUpdate } from './visitor-context.ts';

test('legacy addition, amendment, removal and clearing share a validated format', () => {
  assert.deepEqual(readVisitorContextUpdate({ summary: ' hello ' }), {
    operation: 'upsert',
    summary: 'hello',
  });
  assert.deepEqual(readVisitorContextUpdate({ operation: 'upsert', id: '1', summary: 'new' }), {
    operation: 'upsert',
    id: '1',
    summary: 'new',
  });
  assert.deepEqual(readVisitorContextUpdate({ operation: 'remove', id: '1' }), {
    operation: 'remove',
    id: '1',
  });
  assert.deepEqual(readVisitorContextUpdate({ operation: 'clear' }), { operation: 'clear' });
});
test('malformed or unbounded operations are rejected', () => {
  for (const value of [
    null,
    [],
    'text',
    {},
    { operation: 'remove' },
    { summary: '' },
    { summary: 'x'.repeat(501) },
    { summary: 'ok', id: 15 },
    { summary: 'ok', operation: 'unknown' },
  ]) {
    assert.equal(readVisitorContextUpdate(value), null);
  }
});
