import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ComposerItem } from './composer-draft.ts';
import {
  addComposerItem,
  composerItemText,
  composerMessage,
  consumeComposerItems,
  restoreComposerItems,
  sameComposerItem,
} from './composer-draft.ts';

const first: ComposerItem = {
  id: 'products:a',
  label: 'Catalina',
  instruction: 'Compare Catalina',
  surfaceId: 'recommendation',
  contentId: 'answer-one',
  context: { selection: { id: 'a', price: '$955' } },
};
const second: ComposerItem = {
  ...first,
  id: 'products:b',
  label: 'Willow',
  instruction: 'Compare Willow',
  contentId: 'answer-two',
  context: { selection: { id: 'b', price: '$2,990' } },
};

describe('conversation composer fragments', () => {
  it('shows current field values directly while retaining structured values and free text', () => {
    const details: ComposerItem = {
      ...first,
      id: 'fitting',
      label: 'Fitting details',
      instruction: 'Use these details',
      fields: [
        {
          id: 'day',
          label: 'When can you visit?',
          value: '2026-10-04',
          valueLabel: 'Sunday, October 4',
        },
        { id: 'name', label: 'Name', value: 'Alex' },
        { id: 'phone', label: 'Phone', value: '' },
      ],
    };
    const changed: ComposerItem = {
      ...details,
      fields: [
        {
          id: 'day',
          label: 'When can you visit?',
          value: '2026-10-05',
          valueLabel: 'Monday, October 5',
        },
        { id: 'name', label: 'Name', value: 'Alex' },
        { id: 'phone', label: 'Phone', value: '' },
      ],
    };
    assert.equal(composerItemText(details), 'Sunday, October 4, Name Alex');
    const draft = addComposerItem([details], changed);
    assert.equal(draft.length, 1);
    assert.equal(composerItemText(draft[0]), 'Monday, October 5, Name Alex');
    assert.equal(draft[0].fields?.[0].value, '2026-10-05');
    assert.equal(
      composerMessage('Sunday will not work for me.', draft),
      'Sunday will not work for me.\nUse these details',
    );
  });

  it('keeps a removable label for a cleared group and readable names for object selections', () => {
    assert.equal(composerItemText(first), 'Catalina');
    assert.equal(
      composerItemText({
        ...first,
        label: 'Contact details',
        fields: [{ id: 'name', label: 'Name', value: '  ' }],
      }),
      'Contact details',
    );
  });

  it('stages distinct displayed objects in order and preserves each source', () => {
    const draft = addComposerItem(addComposerItem([], first), second);
    assert.deepStrictEqual(draft, [first, second]);
    assert.equal(
      composerMessage('Which fits a side sleeper?', draft),
      'Which fits a side sleeper?\nCompare Catalina\nCompare Willow',
    );
    assert.deepStrictEqual(
      draft.map((item) => item.contentId),
      ['answer-one', 'answer-two'],
    );
  });

  it('replaces a repeated object in place but distinguishes different surfaces', () => {
    const changed = { ...first, context: { selection: { price: '$1,000' } } };
    assert.deepStrictEqual(addComposerItem([first, second], changed), [changed, second]);
    const elsewhere = { ...first, surfaceId: 'other' };
    assert.deepStrictEqual(addComposerItem([first], elsewhere), [first, elsewhere]);
    assert.equal(sameComposerItem(first, changed), true);
    assert.equal(sameComposerItem(first, elsewhere), false);
  });

  it('does not lose additions or newer versions when a submitted snapshot is consumed', () => {
    const submitted = [first];
    const changed = { ...first, label: 'Updated Catalina' };
    assert.deepStrictEqual(consumeComposerItems([first, second], submitted), [second]);
    assert.deepStrictEqual(consumeComposerItems([changed, second], submitted), [changed, second]);
    assert.deepStrictEqual(submitted, [first]);
  });

  it('restores failed fragments without overwriting newer work or adding duplicates', () => {
    const changed = { ...first, label: 'Updated Catalina' };
    assert.deepStrictEqual(restoreComposerItems([changed], [first, second]), [second, changed]);
    assert.deepStrictEqual(restoreComposerItems([], [first, second]), [first, second]);
    assert.deepStrictEqual(restoreComposerItems([first, second], [first, second]), [first, second]);
  });

  it('leaves fragments alone when a logo or ordinary contextual action sends no draft', () => {
    assert.deepStrictEqual(consumeComposerItems([first, second], []), [first, second]);
    assert.equal(composerMessage('Start over', []), 'Start over');
  });

  it('supports fragment-only messages and rejects unusable fragment identities and labels', () => {
    assert.equal(composerMessage('  ', [first]), 'Compare Catalina');
    for (const field of ['id', 'label', 'instruction']) {
      assert.deepStrictEqual(addComposerItem([second], { ...first, [field]: ' ' }), [second]);
    }
  });
});
