import type { ComponentContract } from '../../../../vendor/agentplace-a2ui/contract-schema.ts';
import {
  settledArrayPrefix,
  settledStringProp,
} from '../../../../vendor/agentplace-a2ui/partial-input.ts';
import type { A2uiComponentNode } from '../../../../vendor/agentplace-a2ui/types.ts';
import { records, text } from '../../../util/fallback-props.ts';

interface Item {
  title: string;
  value: string;
}

function readItems(props: Record<string, unknown>): Item[] {
  return records(props, 'items').map((item) => ({
    title: text(item, 'title'),
    value: text(item, 'value'),
  }));
}

function buildNodes(title: string, items: readonly Item[]): A2uiComponentNode[] {
  const header: A2uiComponentNode[] = title
    ? [{ id: 'header', component: 'ItemBoardHeader', title }]
    : [];
  const rows: A2uiComponentNode[] = items.map((item, index) => ({
    id: `item-${index}`,
    component: 'ItemBoardItem',
    title: item.title,
    value: item.value,
  }));
  return [
    { id: 'root', component: 'Column', children: [...header, ...rows].map((node) => node.id) },
    ...header,
    ...rows,
  ];
}

export const ITEM_BOARD: ComponentContract = {
  component: 'ItemBoard',
  purpose: 'Test fixture: titled items with preformatted values.',
  props: {
    title: { type: 'string', description: 'Board title' },
    items: {
      type: 'array',
      required: true,
      items: {
        title: { type: 'string', required: true, description: 'Item name' },
        value: { type: 'string', required: true, description: 'Preformatted value, e.g. a price' },
      },
      description: 'Items in display order',
    },
  },
  compose: (props) => buildNodes(text(props, 'title'), readItems(props)),
  composePartial: (partialProps) => {
    const title = settledStringProp(partialProps, 'title');
    const items = settledArrayPrefix(readItems(partialProps), (item) => item.title.length > 0);
    if (title.length === 0 && items.length === 0) {
      return { nodes: [] };
    }
    return { nodes: buildNodes(title, items) };
  },
};
