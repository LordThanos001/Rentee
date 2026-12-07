import type {
  ComponentContract,
  FallbackLocalization,
} from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { isRecord } from '../../util/type-guards.ts';
import { records, text } from '../../util/fallback-props.ts';
import {
  formatServerMessage,
  serverMessages,
} from '../../services/server-localization-messages.ts';

export const CHOICE_BOARD: ComponentContract = {
  component: 'ChoiceBoard',
  fallbackTemplate: choiceBoardFallback,
  purpose:
    'Displays grouped options for a meaningful choice. Picking stages that choice in the main composer so the visitor can add instructions before sending. Prefer chat, voice or ordinary suggested replies when grouping is unnecessary. Real availability needs a source; demonstration values must be explicitly labeled Test. A choice never confirms a booking.',
  props: {
    question: {
      type: 'string',
      description: 'Optional question these suggested replies help the visitor answer',
    },
    message: {
      type: 'string',
      description: "Explain why this choice matters to the visitor's task when useful",
    },
    columns: {
      type: 'array',
      required: true,
      items: {
        heading: {
          type: 'string',
          required: true,
          description: 'Name identifying a meaningful group of replies',
        },
        caption: {
          type: 'string',
          description: 'Context that helps distinguish this group of replies',
        },
        items: {
          type: 'array',
          required: true,
          items: {
            id: {
              type: 'string',
              required: true,
              description: 'Stable choice id published on select; preserve for the same choice',
            },
            label: {
              type: 'string',
              required: true,
              description: 'Suggested visitor reply identifying the choice',
            },
            caption: {
              type: 'string',
              description: 'Relevant qualification that helps the visitor understand this reply',
            },
            disabled: {
              type: 'boolean',
              description: 'Gray out and disable this item (e.g. unavailable)',
            },
          },
          description: 'The selectable items in this column',
        },
      },
      description: 'The grouped columns of choices — never invented',
    },
    selectedId: {
      type: 'string',
      description:
        'Currently selected item id, highlighted in place. Re-render the same surfaceId with an updated value to reflect a new selection.',
    },
  },
};

function choiceBoardFallback(
  props: Record<string, unknown>,
  localization?: FallbackLocalization,
): string {
  const title = text(props, 'question', 'title');
  const lines: string[] = [];
  for (const column of records(props, 'columns')) {
    const heading = typeof column.heading === 'string' ? column.heading : '';
    lines.push(`**${heading}**`);
    const items = Array.isArray(column.items) ? column.items.filter(isRecord) : [];
    for (const item of items) {
      const label = typeof item.label === 'string' ? item.label : '';
      const caption = typeof item.caption === 'string' && item.caption ? ` (${item.caption})` : '';
      const itemText = `${label}${caption}`;
      const displayed =
        item.disabled === true
          ? formatServerMessage(localization, serverMessages.unavailableSuffix, {
              label: itemText,
            })
          : itemText;
      lines.push(`- ${displayed}`);
    }
  }
  return [title && `## ${title}`, text(props, 'message', 'subtitle'), lines.join('\n')]
    .filter(Boolean)
    .join('\n\n');
}
