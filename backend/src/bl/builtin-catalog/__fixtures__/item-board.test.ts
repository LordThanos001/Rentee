import assert from 'node:assert';
import { describe, it } from 'node:test';

import { ITEM_BOARD } from './item-board.ts';

const partial = (props: Record<string, unknown>) => ITEM_BOARD.composePartial?.(props).nodes ?? [];
const ids = (nodes: Array<{ id: string }>) => nodes.map((node) => node.id);

describe('authored progressive composition (ItemBoard fixture)', () => {
  it('shows nothing when neither a title nor a finished item exists yet', () => {
    assert.deepStrictEqual(partial({ items: [{ title: 'Espresso', value: '€2' }] }), []);
  });

  it('withholds a title that is the last key seen, because it may still be growing', () => {
    assert.deepStrictEqual(partial({ items: [], title: 'Brea' }), []);
  });

  it('never renders a half-written title even when finished items precede it', () => {
    const nodes = partial({
      items: [{ title: 'Espresso', value: '€2.50' }, { title: 'Croiss' }],
      title: 'Brea',
    });
    assert.deepStrictEqual(ids(nodes), ['root', 'item-0']);
    assert.ok(!JSON.stringify(nodes).includes('Brea'), 'a growing title must never reach the tree');
  });

  it('streams items before the title arrives, so key order cannot disable streaming', () => {
    const nodes = partial({
      items: [{ title: 'Espresso', value: '€2.50' }, { title: 'Croiss' }],
    });
    assert.deepStrictEqual(ids(nodes), ['root', 'item-0']);
  });

  it('shows the header before any item is finished', () => {
    const nodes = partial({ title: 'Breakfast', items: [{ title: 'Espresso' }] });
    assert.deepStrictEqual(ids(nodes), ['root', 'header']);
  });

  it('withholds the only item seen, because a partial parse cannot prove it stopped growing', () => {
    const nodes = partial({ title: 'Breakfast', items: [{ title: 'Espresso', value: '€2' }] });
    assert.deepStrictEqual(ids(nodes), ['root', 'header']);
  });

  it('releases an item once a later one has started', () => {
    const nodes = partial({
      title: 'Breakfast',
      items: [{ title: 'Espresso', value: '€2' }, { title: 'Crois' }],
    });
    assert.deepStrictEqual(ids(nodes), ['root', 'header', 'item-0']);
  });

  it('never emits a half-written value', () => {
    const nodes = partial({
      title: 'Breakfast',
      items: [
        { title: 'Espresso', value: '€2.50' },
        { title: 'Croissant', value: '€' },
      ],
    });
    const values = nodes
      .filter((node) => node.component === 'ItemBoardItem')
      .map((node) => node.value);
    assert.deepStrictEqual(values, ['€2.50']);
  });

  it('grows monotonically as the payload arrives', () => {
    const items = [
      { title: 'Espresso', value: '€2.50' },
      { title: 'Croissant', value: '€3.20' },
      { title: 'Porridge', value: '€5.00' },
    ];
    const counts = [1, 2, 3].map(
      (n) => partial({ title: 'Breakfast', items: items.slice(0, n) }).length,
    );
    assert.deepStrictEqual(counts, [2, 3, 4]);
  });

  it('the final compose includes every item, including the last', () => {
    const nodes =
      ITEM_BOARD.compose?.({
        title: 'Breakfast',
        items: [
          { title: 'Espresso', value: '€2.50' },
          { title: 'Croissant', value: '€3.20' },
        ],
      }) ?? [];
    assert.deepStrictEqual(nodes, [
      { id: 'root', component: 'Column', children: ['header', 'item-0', 'item-1'] },
      { id: 'header', component: 'ItemBoardHeader', title: 'Breakfast' },
      { id: 'item-0', component: 'ItemBoardItem', title: 'Espresso', value: '€2.50' },
      { id: 'item-1', component: 'ItemBoardItem', title: 'Croissant', value: '€3.20' },
    ]);
  });

  it('keeps node ids and content stable so a later emission updates rather than duplicates', () => {
    const streamed = partial({
      title: 'Breakfast',
      items: [{ title: 'Espresso', value: '€2.50' }, { title: 'Croissant' }],
    });
    const final =
      ITEM_BOARD.compose?.({
        title: 'Breakfast',
        items: [
          { title: 'Espresso', value: '€2.50' },
          { title: 'Croissant', value: '€3.20' },
        ],
      }) ?? [];
    assert.deepStrictEqual(ids(streamed), ['root', 'header', 'item-0']);
    assert.deepStrictEqual(streamed.slice(1), final.slice(1, 3));
  });
});
