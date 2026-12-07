import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'best-effort-json-parser';
import { contractToFlatToolSchema } from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { TEXT_BLOCK } from './text-block.ts';
import { isRecord } from '../../util/type-guards.ts';

test('TextBlock exposes assistant framing without legacy authoring fields', () => {
  const schema = contractToFlatToolSchema(TEXT_BLOCK);
  assert.ok(isRecord(schema.properties));
  assert.ok('highlight' in schema.properties);
  assert.equal('title' in schema.properties, false);
  assert.ok('message' in schema.properties);
  assert.equal('body' in schema.properties, false);
  assert.ok('blocks' in schema.properties);
  assert.equal('subtitle' in schema.properties, false);
});

test('TextBlock streams growing prose before a field or the tool input completes', () => {
  assert.ok(TEXT_BLOCK.composePartial);
  const raw = JSON.stringify({
    message: 'Добро пожаловать\n\nA "quoted" explanation',
    highlight: 'A useful title',
    blocks: [],
  });
  let sawEarlyContent = false;
  let sawGrowingBody = false;
  for (let length = 2; length < raw.length; length++) {
    let partial: unknown;
    try {
      partial = parse(raw.slice(0, length));
    } catch {
      continue;
    }
    if (!isRecord(partial)) continue;
    const nodes = TEXT_BLOCK.composePartial(partial).nodes;
    for (const node of nodes) {
      sawEarlyContent = true;
      for (const [key, expected] of Object.entries({
        message: 'Добро пожаловать\n\nA "quoted" explanation',
        highlight: 'A useful title',
      })) {
        if (key in node) {
          assert.equal(typeof node[key], 'string');
          assert.ok(expected.startsWith(String(node[key])), JSON.stringify(node));
          if (key === 'message' && node[key] !== expected) sawGrowingBody = true;
        }
      }
      assert.equal(node.id, 'root');
    }
  }
  assert.ok(sawEarlyContent);
  assert.ok(sawGrowingBody);
});

test('TextBlock preserves saved subtitles in composition, previews and fallback text', () => {
  assert.ok(TEXT_BLOCK.compose);
  assert.ok(TEXT_BLOCK.composePartial);
  assert.ok(typeof TEXT_BLOCK.fallbackTemplate === 'function');

  for (const props of [
    { title: 'Welcome', subtitle: 'How can we help?', body: 'Tell us what you need.' },
    { subtitle: 'How can we help?' },
  ]) {
    const expected = [{ ...props, id: 'root', component: 'TextBlock' }];
    assert.deepEqual(TEXT_BLOCK.compose(props), expected);
    assert.deepEqual(TEXT_BLOCK.composePartial(props).nodes, expected);
    assert.equal(
      TEXT_BLOCK.fallbackTemplate(props),
      [props.title && `## ${props.title}`, props.subtitle, props.body].filter(Boolean).join('\n\n'),
    );
  }
});

test('TextBlock withholds incomplete media and actions and keeps final root identity', () => {
  assert.ok(TEXT_BLOCK.composePartial);
  assert.ok(TEXT_BLOCK.compose);
  const blocks = [
    { type: 'image', imageUrl: 'https://example.com/photo' },
    { type: 'button', label: 'Choose' },
    { type: 'text', text: 'Grounded explanation' },
    { type: 'image', imageUrl: 'https://example.com/ready', imageAlt: 'Useful description' },
    { type: 'text', text: 'still growing' },
  ];
  const preview = TEXT_BLOCK.composePartial({ blocks }).nodes;
  assert.deepEqual(preview, [{ id: 'root', component: 'TextBlock', blocks: blocks.slice(2) }]);
  assert.equal(TEXT_BLOCK.compose({ title: 'Complete' })[0].id, preview[0].id);
  assert.deepEqual(TEXT_BLOCK.composePartial({ title: 'incomplete' }).nodes, [
    { id: 'root', component: 'TextBlock', title: 'incomplete' },
  ]);
});
