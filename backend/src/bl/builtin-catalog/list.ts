import type { ComponentContract } from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { records, text } from '../../util/fallback-props.ts';

interface ListItemGroup {
  section?: string;
  items: Record<string, unknown>[];
}

/** Groups items by their `section` field, preserving the order each distinct
 *  section (or the sectionless bucket) first appears — not just consecutive
 *  runs. Shared by the fallback markdown and (mirrored) the client renderer. */
function groupBySection(items: Record<string, unknown>[]): ListItemGroup[] {
  const groups: ListItemGroup[] = [];
  const groupIndexBySection = new Map<string | undefined, number>();
  for (const item of items) {
    const section = typeof item.section === 'string' && item.section ? item.section : undefined;
    let groupIndex = groupIndexBySection.get(section);
    if (groupIndex === undefined) {
      groupIndex = groups.length;
      groupIndexBySection.set(section, groupIndex);
      groups.push({ section, items: [] });
    }
    groups[groupIndex]?.items.push(item);
  }
  return groups;
}

function formatItemLine(item: Record<string, unknown>): string {
  const title = typeof item.title === 'string' ? item.title : '';
  const value = typeof item.value === 'string' ? item.value : '';
  const description = text(item, 'explanation', 'description');
  let line = `- ${title}`;
  if (value) {
    line += ` — ${value}`;
  }
  if (description) {
    line += `: ${description}`;
  }
  return line;
}

function listFallback(props: Record<string, unknown>): string {
  const title = text(props, 'highlight', 'title');
  const lines: string[] = [];
  if (title) {
    lines.push(`### ${title}`);
  }
  for (const group of groupBySection(records(props, 'items'))) {
    if (group.section) {
      lines.push(`**${group.section}**`);
    }
    for (const item of group.items) {
      lines.push(formatItemLine(item));
    }
  }
  return lines.filter(Boolean).join('\n');
}

export const LIST: ComponentContract = {
  component: 'List',
  purpose:
    'Presents compact explorable rows of results, facts or options, optionally grouped. Rows ask for explanation by default; selectable mode stages a choice in the main message draft. Can answer a list request directly; row descriptions are secondary details, not long-form explanations.',
  fallbackTemplate: listFallback,
  props: {
    highlight: {
      type: 'string',
      description: 'Optional thought explaining why these items matter in this answer',
    },
    items: {
      type: 'array',
      required: true,
      items: {
        id: {
          type: 'string',
          description: 'Stable identifier for this row, echoed back on selectItem',
        },
        title: {
          type: 'string',
          required: true,
          description: 'Emphasized row name or concise fact',
        },
        explanation: {
          type: 'string',
          description: "Explain this item's meaning or relevance to the visitor",
        },
        value: {
          type: 'string',
          description:
            'Trailing text shown at the end of the row (e.g. a price or time). PRE-FORMATTED — the component never computes it.',
        },
        section: {
          type: 'string',
          description:
            'Small uppercase group label; rows sharing it are grouped in first-appearance order',
        },
      },
      description: 'Rows to display, in order',
    },
    selectable: {
      type: 'boolean',
      description:
        'Default false, rows explore their content. True adds this choice to the main message draft without sending.',
    },
  },
};
