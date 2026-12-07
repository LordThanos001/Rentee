import { text } from '../../util/fallback-props.ts';
import type {
  ComponentContract,
  FallbackLocalization,
} from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import type { A2uiComponentNode } from '../../../vendor/agentplace-a2ui/types.ts';
import {
  settledArrayPrefix,
  settledStringProp,
} from '../../../vendor/agentplace-a2ui/partial-input.ts';
import { isRecord } from '../../util/type-guards.ts';
import {
  formatServerMessage,
  serverMessages,
} from '../../services/server-localization-messages.ts';

export const CHART: ComponentContract = {
  component: 'Chart',
  purpose:
    'Explains grounded numeric data as a bar, line, area, or pie chart. Clicking the chart requests a contextual explanation; retain native data tooltips.',
  fallbackTemplate: chartFallback,
  props: {
    chartType: {
      type: 'string',
      required: true,
      enum: ['bar', 'line', 'area', 'pie'],
      description:
        'bar = compare categories, line/area = change over time, pie = parts of a whole (few slices only)',
    },
    highlight: {
      type: 'string',
      description:
        'Optional grounded takeaway or factual name identifying the data being explained',
    },
    explanation: {
      type: 'string',
      description:
        'Explain what the data means for this question, preserving scope, units and relevant qualifications',
    },
    categories: {
      type: 'array',
      required: true,
      items: { type: 'string', description: 'Category label (x-axis tick or pie slice name)' },
      description: 'X-axis labels (or pie slice names), in display order',
    },
    series: {
      type: 'array',
      required: true,
      items: {
        label: { type: 'string', required: true, description: 'Series name (shown in the legend)' },
        values: {
          type: 'array',
          required: true,
          items: { type: 'number', description: 'Value' },
          description:
            "One number per category, same order as 'categories'. PRE-COMPUTED — the component never computes.",
        },
      },
      description:
        'The series to plot (1-6). Colors are assigned automatically — never specify them.',
    },
    stacked: { type: 'boolean', description: 'Stack bar/area series instead of grouping' },
  },
  publishes: {},
  actions: {},
  composePartial: composePartialChart,
};

function composePartialChart(props: Record<string, unknown>): { nodes: A2uiComponentNode[] } {
  const node: A2uiComponentNode = { id: 'root', component: 'Chart' };
  for (const key of ['highlight', 'explanation', 'title', 'description']) {
    if (typeof props[key] === 'string') {
      node[key] = props[key];
    }
  }
  const kind = settledStringProp(props, 'chartType');
  if (kind === 'bar' || kind === 'line' || kind === 'area' || kind === 'pie') {
    node.chartType = kind;
    if (typeof props.stacked === 'boolean') {
      node.stacked = props.stacked;
    }
    const categories = settledArrayPrefix(
      Array.isArray(props.categories) ? props.categories : [],
      (value) => typeof value === 'string',
    );
    const series: Array<{ label: string; values: number[] }> = [];
    for (const entry of Array.isArray(props.series) ? props.series : []) {
      if (!isRecord(entry)) {
        break;
      }
      const label = settledStringProp(entry, 'label');
      const rawValues = Array.isArray(entry.values) ? entry.values : [];
      const values = settledArrayPrefix(
        rawValues,
        (value) => typeof value === 'number' && Number.isFinite(value),
      ).filter((value): value is number => typeof value === 'number');
      // A partial exponent can parse as [1, "e-7"]; its apparent numeric sibling is not settled.
      const next = rawValues[values.length];
      if (typeof next !== 'number' || !Number.isFinite(next)) {
        values.pop();
      }
      if (!label || values.length === 0) {
        break;
      }
      series.push({ label, values: values.slice(0, categories.length) });
    }
    const pointCount =
      kind === 'pie'
        ? (series[0]?.values.length ?? 0)
        : Math.max(0, ...series.map((entry) => entry.values.length));
    if (pointCount > 0) {
      node.categories = categories.slice(0, pointCount);
      node.series = series;
    }
  }
  return {
    nodes:
      ['highlight', 'explanation', 'title', 'description'].some((key) => key in node) || node.series
        ? [node]
        : [],
  };
}

function chartFallback(
  props: Record<string, unknown>,
  localization?: FallbackLocalization,
): string {
  const categories = Array.isArray(props.categories)
    ? props.categories.map((c) => (typeof c === 'string' ? c : ''))
    : [];
  const series = Array.isArray(props.series) ? props.series.filter(isRecord) : [];
  const lines = [
    formatServerMessage(localization, serverMessages.chartLabel, {
      type: typeof props.chartType === 'string' ? props.chartType : '',
    }),
  ];
  const highlight = text(props, 'highlight', 'title');
  const explanation = text(props, 'explanation', 'description');
  if (highlight) lines.push(`### ${highlight}`);
  if (explanation) lines.push(explanation);
  const labels = series.map((entry, index) =>
    typeof entry.label === 'string'
      ? entry.label
      : formatServerMessage(localization, serverMessages.seriesLabel, { number: index + 1 }),
  );
  categories.forEach((category, rowIndex) => {
    const points = series.flatMap((entry, seriesIndex) => {
      const values = Array.isArray(entry.values) ? entry.values : [];
      const value = values[rowIndex];
      return typeof value === 'number' ? [`${labels[seriesIndex]}: ${value}`] : [];
    });
    lines.push(`- ${category}: ${points.join('; ')}`);
  });
  return lines.filter(Boolean).join('\n');
}
