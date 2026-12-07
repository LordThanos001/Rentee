import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ComponentContract } from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import {
  contractToFlatToolSchema,
  validateComponentProps,
} from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { BUILTIN_SURFACE_CONTRACTS } from './index.ts';
import { createSectionStackContract } from './section-stack.ts';
import { buildSurfaceEvents, splitToolInput } from '../tools/impl/render-surface.helpers.ts';
import { isRecord } from '../../util/type-guards.ts';

test('model schemas expose only canonical framing and keep it optional', () => {
  for (const name of [
    'TextBlock',
    'OptionGrid',
    'ChoiceBoard',
    'Form',
    'Summary',
    'List',
    'Steps',
    'Table',
    'Chart',
    'Video',
  ]) {
    const contract = BUILTIN_SURFACE_CONTRACTS[name];
    const schema = contractToFlatToolSchema(contract);
    assert.ok(isRecord(schema.properties));
    const framing = name === 'ChoiceBoard' ? 'question' : 'highlight';
    assert.ok(framing in schema.properties, name);
    assert.ok(!contract.props[framing].required, name);
    for (const legacy of ['title', 'subtitle', 'body', 'confirmedTitle', 'confirmedSubtitle']) {
      assert.equal(legacy in schema.properties, false, `${name}.${legacy}`);
    }
  }
  const listItems = BUILTIN_SURFACE_CONTRACTS.List.props.items.items;
  const options = BUILTIN_SURFACE_CONTRACTS.OptionGrid.props.options.items;
  assert.ok(listItems && 'title' in listItems);
  assert.ok(options && 'name' in options);
});

function project(contract: ComponentContract, props: Record<string, unknown>): string {
  assert.ok(contract.fallbackTemplate);
  return contract.fallbackTemplate(props);
}

const examples: Array<{
  name: string;
  facts: Record<string, unknown>;
  canonical?: string;
  oldMessage?: string;
}> = [
  { name: 'TextBlock', facts: {}, canonical: 'message', oldMessage: 'body' },
  {
    name: 'OptionGrid',
    facts: { options: [{ id: 'a', name: 'Option A' }] },
    canonical: 'message',
    oldMessage: 'subtitle',
  },
  {
    name: 'ChoiceBoard',
    facts: { columns: [{ heading: 'Today', items: [{ id: 'pm', label: 'Afternoon' }] }] },
    canonical: 'message',
    oldMessage: 'subtitle',
  },
  {
    name: 'Form',
    facts: { fields: [{ id: 'name', label: 'Name', kind: 'text' }] },
    canonical: 'message',
    oldMessage: 'subtitle',
  },
  {
    name: 'Summary',
    facts: { lines: [{ key: 'time', label: 'Time', value: '2 PM' }] },
  },
  { name: 'List', facts: { items: [{ title: 'Option A' }] } },
  { name: 'Steps', facts: { steps: [{ label: 'Delivery', state: 'pending' }] } },
  {
    name: 'Table',
    facts: { columns: [{ header: 'Size', accessor: 'size' }], rows: [['Standard']] },
    canonical: 'explanation',
    oldMessage: 'description',
  },
  {
    name: 'Chart',
    facts: { chartType: 'bar', categories: ['A'], series: [{ label: 'Count', values: [2] }] },
    canonical: 'explanation',
    oldMessage: 'description',
  },
  { name: 'Video', facts: { src: 'https://example.com/video.mp4' } },
];

for (const example of examples) {
  test(`${example.name} projects new and saved framing, with canonical empty values winning`, () => {
    const contract = BUILTIN_SURFACE_CONTRACTS[example.name];
    const headingKey = example.name === 'ChoiceBoard' ? 'question' : 'highlight';
    const old = {
      ...example.facts,
      title: 'A useful thought',
      ...(example.oldMessage ? { [example.oldMessage]: 'Its explanation.' } : {}),
    };
    const current = {
      ...example.facts,
      [headingKey]: 'A useful thought',
      ...(example.canonical ? { [example.canonical]: 'Its explanation.' } : {}),
    };
    assert.deepEqual(validateComponentProps(contract, current), []);
    assert.deepEqual(validateComponentProps(contract, example.facts), []);
    assert.equal(project(contract, current), project(contract, old));
    const mixed = {
      ...old,
      [headingKey]: '',
      ...(example.canonical ? { [example.canonical]: '' } : {}),
    };
    assert.doesNotMatch(project(contract, mixed), /A useful thought|Its explanation/);
    assert.deepEqual(
      splitToolInput(contract, { surfaceId: 's', ...current, title: 'Stale' }).props,
      current,
    );
  });
}

test('nested explanations retain identity and legacy values in channel projections', () => {
  for (const [name, current, legacy] of [
    [
      'OptionGrid',
      { options: [{ id: 'a', name: 'Option A', explanation: 'Why it fits' }] },
      { options: [{ id: 'a', name: 'Option A', description: 'Why it fits' }] },
    ],
    [
      'List',
      { items: [{ id: 'a', title: 'Option A', explanation: 'Why it fits' }] },
      { items: [{ id: 'a', title: 'Option A', description: 'Why it fits' }] },
    ],
    [
      'Steps',
      { steps: [{ label: 'Delivery', explanation: 'Why it fits', state: 'pending' }] },
      { steps: [{ label: 'Delivery', caption: 'Why it fits', state: 'pending' }] },
    ],
  ] satisfies Array<[string, Record<string, unknown>, Record<string, unknown>]>) {
    assert.equal(
      project(BUILTIN_SURFACE_CONTRACTS[name], current),
      project(BUILTIN_SURFACE_CONTRACTS[name], legacy),
    );
    assert.match(project(BUILTIN_SURFACE_CONTRACTS[name], current), /Why it fits/);
  }
});

test('chart streaming carries canonical prose and explicit omissions without premature data', () => {
  const chart = BUILTIN_SURFACE_CONTRACTS.Chart;
  assert.ok(chart.composePartial);
  assert.deepEqual(chart.composePartial({ chartType: 'bar', stacked: false }).nodes, []);
  const props = {
    highlight: '',
    title: 'Saved thought',
    explanation: 'Compare the two totals.',
  };
  const node = chart.composePartial(props).nodes[0];
  assert.equal(node.highlight, '');
  assert.equal(node.explanation, props.explanation);
  assert.equal(node.series, undefined);
  assert.doesNotMatch(project(chart, node), /Saved thought/);
  assert.match(project(chart, node), /Compare the two totals/);
});

test('confirmed results preserve their message without reverting to draft framing', () => {
  const props = {
    status: 'confirmed',
    title: 'Old draft',
    confirmedTitle: 'Old result',
    confirmedSubtitle: 'Old explanation',
    confirmedHighlight: '',
    confirmedMessage: 'Your time is reserved.',
    lines: [{ label: 'Time', value: '2 PM' }],
  };
  const result = project(BUILTIN_SURFACE_CONTRACTS.Summary, props);
  assert.match(result, /Your time is reserved/);
  assert.doesNotMatch(result, /Old/);
});

test('generic projections and nested compositions read assistant prose without prop labels', () => {
  const prose: ComponentContract = {
    component: 'Advice',
    purpose: 'Explain.',
    props: {
      highlight: { type: 'string', description: 'Thought' },
      message: { type: 'string', description: 'Reply' },
    },
  };
  const props = { highlight: 'Try Option A', message: 'It fits your budget.' };
  const direct = buildSurfaceEvents({ surfaceId: 's', catalogId: 'test', contract: prose, props });
  assert.ok(direct.ok);
  assert.equal(direct.fallbackMarkdown, '# Try Option A\nIt fits your budget.');
  const stack = createSectionStackContract({ Advice: prose });
  assert.equal(
    project(stack, { sections: [{ component: 'Advice', props }] }),
    '**Try Option A**\nIt fits your budget.',
  );
});
