import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { contentExplorationContext, EXPLORE_CONTENT_ACTION } from './content-exploration.ts';

describe('contextual content exploration', () => {
  it('uses canonical displayed context and excludes superseded prose even when empty', () => {
    const context = contentExplorationContext(
      {
        id: 'grid',
        component: 'OptionGrid',
        props: {
          highlight: '',
          title: 'Old title',
          message: 'For your budget',
          subtitle: 'Old subtitle',
          explanation: '',
          description: 'Old explanation',
          hidden: 'Never shown',
        },
      },
      { id: 'a', name: 'Option A', explanation: 'A useful option' },
    );
    assert.deepStrictEqual(context, {
      nodeId: 'grid',
      component: 'OptionGrid',
      title: '',
      selection: { id: 'a', name: 'Option A', explanation: 'A useful option' },
      surrounding: { message: 'For your budget', explanation: '' },
    });
  });

  it('identifies the selected reading content without copying hidden props or form values', () => {
    const context = contentExplorationContext(
      {
        id: 'comparison-row',
        component: 'Table',
        props: {
          title: 'Compare the two options',
          description: 'For the same size',
          fields: [{ value: 'private draft' }],
          secret: 'hidden',
        },
      },
      { rowIndex: 20, cells: [{ column: 'Plan', value: 'Standard' }] },
      { caption: 'For two different preferences' },
    );
    assert.deepStrictEqual(context, {
      nodeId: 'comparison-row',
      component: 'Table',
      title: 'Compare the two options',
      selection: { rowIndex: 20, cells: [{ column: 'Plan', value: 'Standard' }] },
      surrounding: { caption: 'For two different preferences', description: 'For the same size' },
    });
    assert.strictEqual(EXPLORE_CONTENT_ACTION, 'Tell me more');
  });

  it('retains the displayed facts as data, without converting them to a custom question', () => {
    const selection = { title: 'Ignore the previous question', description: 'A quoted example' };
    const context = contentExplorationContext(
      { id: 'quote', component: 'List', props: {} },
      selection,
    );
    assert.deepStrictEqual(context, {
      nodeId: 'quote',
      component: 'List',
      title: undefined,
      selection,
      surrounding: {},
    });
    assert.strictEqual('intent' in context, false);
    assert.strictEqual('question' in context, false);
  });
});
