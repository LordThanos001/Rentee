import { describe, it } from 'node:test';
import assert from 'node:assert';
import { formatUiStatePayload } from './ui-state-injection.ts';

describe('formatUiStatePayload', () => {
  it('renders a delimited, deeply key-sorted element for a non-empty state', () => {
    assert.strictEqual(
      formatUiStatePayload({ b: 2, a: { y: 1, x: 2 } }),
      '<ui_state>\n{"a":{"x":2,"y":1},"b":2}\n</ui_state>',
    );
  });

  it('returns empty string for empty / non-object state', () => {
    assert.strictEqual(formatUiStatePayload({}), '');
    assert.strictEqual(formatUiStatePayload(null), '');
    assert.strictEqual(formatUiStatePayload('nope'), '');
    assert.strictEqual(formatUiStatePayload(['a']), '');
  });

  it('truncates an oversized state', () => {
    const payload = formatUiStatePayload({ blob: 'x'.repeat(10_000) });
    assert.strictEqual(
      payload,
      `<ui_state>\n${`{"blob":"${'x'.repeat(10_000)}"}`.slice(0, 4000)}…(truncated)\n</ui_state>`,
    );
  });
});
