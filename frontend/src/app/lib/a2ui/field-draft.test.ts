import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stageFieldDraft } from './field-draft.ts';
import type { ComposerItem, ComposerItemInput } from '../stage/composer-draft.ts';
import {
  addComposerItem,
  composerAction,
  composerMessage,
  consumeComposerItems,
  restoreComposerItems,
} from '../stage/composer-draft.ts';

const fieldGroup = {
  id: 'contact',
  label: 'Contact details',
  instruction: 'Use these details',
  context: { test: true },
  fields: [
    { id: 'name', label: 'Name', path: '/name', value: 'Existing name' },
    { id: 'email', label: 'Email', path: '/email', kind: 'email' },
    { id: 'time', label: 'Time', path: '/time', options: [{ value: '13:00', label: '1 PM' }] },
    { id: 'password', label: 'Password', path: '/password', kind: 'password' },
    { id: 'card', label: 'Card', path: '/card', kind: 'card' },
  ],
};

describe('native field input joins the conversation draft', () => {
  it('captures declared fields before blur, supports partial/cleared input, and excludes hidden values', () => {
    const values: Record<string, string> = {
      '/email': 'a@example.test',
      '/time': '13:00',
      '/password': 'private',
      '/card': 'private',
      '/other': 'unrelated',
    };
    const staged: ComposerItemInput[] = [];
    const api = {
      getValue: (path: string) => values[path],
      addToMessage: (item: ComposerItemInput) => staged.push(item),
    };
    stageFieldDraft(api, fieldGroup);
    assert.deepStrictEqual(staged[0].fields, [
      { id: 'name', label: 'Name', value: 'Existing name' },
      { id: 'email', label: 'Email', value: 'a@example.test' },
      { id: 'time', label: 'Time', value: '13:00', valueLabel: '1 PM' },
    ]);
    values['/email'] = '';
    stageFieldDraft(api, fieldGroup);
    assert.equal(staged[1].fields?.find((field) => field.id === 'email')?.value, '');
    assert.equal(staged[0].fields?.find((field) => field.id === 'email')?.value, 'a@example.test');
    assert.deepStrictEqual(staged[0].context, { test: true });
    assert.equal(JSON.stringify(staged).includes('private'), false);
    assert.equal(JSON.stringify(staged).includes('unrelated'), false);
  });

  it('updates one attachment, sends with optional text, and restores failed versions without replacing new edits', () => {
    let draft: ComposerItem[] = [];
    let email = 'a@example.test';
    const api = {
      getValue: (path: string) => (path === '/email' ? email : undefined),
      addToMessage: (item: ComposerItemInput) => {
        draft = addComposerItem(draft, { ...item, surfaceId: 'fitting' });
      },
    };
    stageFieldDraft(api, fieldGroup);
    email = 'updated@example.test';
    stageFieldDraft(api, fieldGroup);
    assert.equal(draft.length, 1);
    assert.equal(draft[0].fields?.[1].value, email);
    assert.equal(
      composerMessage('After lunch, please', draft),
      'After lunch, please\nUse these details',
    );
    assert.equal(composerMessage('', draft), 'Use these details');
    assert.deepStrictEqual(composerAction(draft), {
      surfaceId: 'fitting',
      name: 'Use message draft',
      context: { items: draft },
    });
    const submitted = draft;
    draft = consumeComposerItems(draft, submitted);
    email = 'newer@example.test';
    stageFieldDraft(api, fieldGroup);
    draft = restoreComposerItems(draft, submitted);
    assert.equal(draft.length, 1);
    assert.equal(draft[0].fields?.[1].value, email);
  });

  it('needs an active composer and does not stage sensitive-only groups', () => {
    stageFieldDraft(null, fieldGroup);
    stageFieldDraft({ getValue: () => '' }, fieldGroup);
    stageFieldDraft(
      {
        getValue: () => 'private',
        addToMessage: () => assert.fail('sensitive input must stay local'),
      },
      {
        ...fieldGroup,
        fields: [{ id: 'password', label: 'Password', path: '/password', kind: 'password' }],
      },
    );
    assert.equal(composerAction([]), undefined);
  });

  it('uses the displayed recap for read-only details instead of an earlier manual value', () => {
    const staged: ComposerItemInput[] = [];
    stageFieldDraft(
      { getValue: () => 'Earlier manual value', addToMessage: (item) => staged.push(item) },
      { ...fieldGroup, fields: [{ id: 'time', label: 'Time', value: 'Latest spoken correction' }] },
    );
    assert.deepStrictEqual(staged[0].fields, [
      { id: 'time', label: 'Time', value: 'Latest spoken correction' },
    ]);
  });
});
