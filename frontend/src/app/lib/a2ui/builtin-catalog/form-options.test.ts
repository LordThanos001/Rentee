import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFormColumns, readFormOptions } from './form-options.ts';
import { UiStateStore } from '../../state/UiStateStore.ts';

describe('Form options', () => {
  it('preserves selection identity when translated options change order', () => {
    const state = new UiStateStore();
    const path = '/surfaces/enquiry/form/topic';
    const initial = readFormOptions([
      { value: 'question', label: 'General question' },
      { value: 'quote', label: 'Quote' },
    ]);
    assert.ok(initial);
    state.setLocal(path, initial[1].value);

    const translated = readFormOptions([
      { value: 'quote', label: 'Предложение' },
      { value: 'question', label: 'Общий вопрос' },
    ]);
    assert.deepStrictEqual(
      translated?.find((option) => option.value === state.get(path)),
      {
        value: 'quote',
        label: 'Предложение',
      },
    );
    assert.strictEqual(state.get(path), 'quote');
  });

  it('reads historical string options without migrating their stored identities', () => {
    assert.deepStrictEqual(readFormOptions(['General question', 'Quote']), [
      { value: 'General question', label: 'General question' },
      { value: 'Quote', label: 'Quote' },
    ]);
  });

  it('ignores malformed options instead of inventing labels or values', () => {
    assert.strictEqual(readFormOptions(null), undefined);
    assert.strictEqual(readFormOptions([]), undefined);
    assert.deepStrictEqual(
      readFormOptions([
        null,
        3,
        { value: 'missing-label' },
        { label: 'missing value' },
        { value: 4, label: 'Wrong type' },
        { value: 'ok', label: 'Valid' },
      ]),
      [{ value: 'ok', label: 'Valid' }],
    );
  });

  it('reads columns written as strings or numbers and defaults to two', () => {
    assert.strictEqual(readFormColumns('1'), 1);
    assert.strictEqual(readFormColumns(1), 1);
    assert.strictEqual(readFormColumns('2'), 2);
    assert.strictEqual(readFormColumns(2), 2);
    assert.strictEqual(readFormColumns(undefined), 2);
    assert.strictEqual(readFormColumns('3'), 2);
  });
});
