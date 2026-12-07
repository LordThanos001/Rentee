import { text } from '../../util/fallback-props.ts';
import type { ComponentContract } from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { isRecord } from '../../util/type-guards.ts';

export const TABLE: ComponentContract = {
  component: 'Table',
  purpose:
    'Presents structured comparisons or exact records. Can answer a tabular request directly; compose with readable prose when the visitor needs interpretation.',
  fallbackTemplate: tableFallback,
  props: {
    highlight: {
      type: 'string',
      description:
        'Optional grounded takeaway or factual name identifying this comparison or dataset',
    },
    explanation: {
      type: 'string',
      description: 'Explain how to interpret this comparison, including relevant scope or units',
    },
    caption: {
      type: 'string',
      description: 'Source or qualification needed to understand these facts',
    },
    columns: {
      type: 'array',
      required: true,
      items: {
        header: {
          type: 'string',
          required: true,
          description: 'Text displayed in the table header',
        },
        accessor: {
          type: 'string',
          required: true,
          description: 'Column key; row cells are matched by column position, not by this key',
        },
      },
      description: 'Array of column definitions',
    },
    rows: {
      type: 'array',
      required: true,
      items: {
        type: 'array',
        description:
          "Array representing a single row of data. Each value corresponds to a column, in the same order as defined in 'columns'.",
        items: { type: 'string', description: 'Cell value' },
      },
      description: 'Table data: one array per row',
    },
    footer: {
      type: 'array',
      items: {
        content: {
          type: 'string',
          required: true,
          description: 'Content to display in the footer cell',
        },
        colSpan: { type: 'number', required: true, description: 'Number of columns to span' },
      },
      description: 'Array of footer cell definitions',
    },
  },
  publishes: {},
  actions: {},
};

function tableFallback(props: Record<string, unknown>): string {
  const columns = Array.isArray(props.columns) ? props.columns.filter(isRecord) : [];
  const headers = columns.map((column) => (typeof column.header === 'string' ? column.header : ''));
  const rows = Array.isArray(props.rows) ? props.rows.filter(Array.isArray) : [];
  const lines: string[] = [];
  const highlight = text(props, 'highlight', 'title');
  const explanation = text(props, 'explanation', 'description');
  if (highlight) lines.push(`### ${highlight}`);
  if (explanation) lines.push(explanation);
  if (typeof props.caption === 'string' && props.caption) {
    lines.push(props.caption);
  }
  if (headers.length > 0) {
    lines.push(`| ${headers.join(' | ')} |`);
    lines.push(`| ${headers.map(() => '---').join(' | ')} |`);
    for (const row of rows) {
      lines.push(
        `| ${row.map((cell: unknown) => (typeof cell === 'string' ? cell : '')).join(' | ')} |`,
      );
    }
  }
  const footer = Array.isArray(props.footer) ? props.footer.filter(isRecord) : [];
  if (footer.length > 0) {
    lines.push('');
    lines.push(
      footer.map((cell) => (typeof cell.content === 'string' ? cell.content : '')).join(' · '),
    );
  }
  return lines.filter(Boolean).join('\n');
}
