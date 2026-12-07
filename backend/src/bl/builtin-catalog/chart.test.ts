import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'best-effort-json-parser';
import { CHART } from './chart.ts';
import { createSectionStackContract } from './section-stack.ts';
import { isRecord } from '../../util/type-guards.ts';

for (const chartType of ['bar', 'line', 'area', 'pie']) {
  test(`${chartType} has a typed text alternative with caption and exact series values`, () => {
    assert.ok(CHART.fallbackTemplate);
    const fallback = CHART.fallbackTemplate({
      chartType,
      title: 'Sample data',
      description: 'Illustrative units, not business figures.',
      categories: ['January', 'February', 'March'],
      series: [{ label: 'Units', values: [0, -1.5, 1e-7] }],
    });
    assert.ok(fallback.toLowerCase().startsWith(`${chartType} chart`));
    assert.match(fallback, /Illustrative units, not business figures/);
    assert.match(fallback, /January: Units: 0/);
    assert.match(fallback, /February: Units: -1\.5/);
    assert.match(fallback, /March: Units: 1e-7/);
    assert.doesNotMatch(fallback, /\|/);
  });

  test(`${chartType} reveals its heading and safe data prefixes before tool input finishes`, () => {
    assert.ok(CHART.composePartial);
    const categories = ['January', 'February', 'March', 'April'];
    const values = [120, -23.75, 1e-7, 42];
    const raw = JSON.stringify({
      chartType,
      title: 'Monthly orders',
      categories,
      series: [{ label: 'Orders', values }],
    });
    let sawHeading = false;
    let sawGrowingData = false;
    for (let length = 2; length < raw.length; length++) {
      let partial: unknown;
      try {
        partial = parse(raw.slice(0, length));
      } catch {
        continue;
      }
      if (!isRecord(partial)) {
        continue;
      }
      const node = CHART.composePartial(partial).nodes[0];
      if (!node) {
        continue;
      }
      assert.equal(node.id, 'root');
      assert.equal(node.component, 'Chart');
      if (typeof node.title === 'string') {
        assert.ok('Monthly orders'.startsWith(node.title));
        if (!node.series) {
          sawHeading = true;
        }
      }
      if (!Array.isArray(node.series)) {
        continue;
      }
      assert.ok(Array.isArray(node.categories));
      assert.deepEqual(node.categories, categories.slice(0, node.categories.length));
      for (const entry of node.series) {
        assert.ok(isRecord(entry));
        assert.equal(entry.label, 'Orders');
        assert.ok(Array.isArray(entry.values));
        assert.deepEqual(entry.values, values.slice(0, entry.values.length));
        assert.equal(entry.values.length, node.categories.length);
        if (entry.values.length > 0 && entry.values.length < values.length) {
          sawGrowingData = true;
        }
      }
    }
    assert.ok(sawHeading, 'heading appears while the data is still missing');
    assert.ok(sawGrowingData, 'completed numeric values appear before the final argument');
  });
}

test('additional series preserve earlier points and never invent missing numbers', () => {
  assert.ok(CHART.composePartial);
  const node = CHART.composePartial({
    chartType: 'bar',
    categories: ['A', 'B', 'C', 'D'],
    series: [
      { label: 'First', values: [12, 24, 36, 48] },
      { label: 'Second', values: [5, 6] },
    ],
  }).nodes[0];
  assert.deepEqual(node.categories, ['A', 'B', 'C']);
  assert.deepEqual(node.series, [
    { label: 'First', values: [12, 24, 36] },
    { label: 'Second', values: [5] },
  ]);
});

test('malformed data cannot shift category alignment or leak partial numbers', () => {
  assert.ok(CHART.composePartial);
  const node = CHART.composePartial({
    chartType: 'bar',
    categories: ['A', 'B', 'C', 'D'],
    series: [{ label: 'Values', values: [12, 24, null, 48] }],
  }).nodes[0];
  assert.deepEqual(node.categories, ['A']);
  assert.deepEqual(node.series, [{ label: 'Values', values: [12] }]);
  assert.deepEqual(CHART.composePartial({ chartType: 'bar', series: [] }).nodes, []);
});

test('a Chart inside SectionStack uses the same progressive contract and stable node identity', () => {
  const stack = createSectionStackContract({ Chart: CHART });
  assert.ok(stack.composePartial);
  assert.ok(stack.compose);
  const props = { sections: [{ component: 'Chart', props: { title: 'Monthly orders' } }] };
  const preview = stack.composePartial(props).nodes;
  const final = stack.compose(props);
  assert.equal(preview[1].title, 'Monthly orders');
  assert.equal(preview[1].component, 'Chart');
  assert.equal(preview[1].id, final[1].id);
});
