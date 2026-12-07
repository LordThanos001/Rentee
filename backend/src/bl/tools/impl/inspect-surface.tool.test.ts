import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StateTree, InMemoryStateBackend } from '../../agent/agent-library.ts';
import { InspectSurfaceTool, SurfaceArtifactReader } from './inspect-surface.tool.ts';
import { A2UI_EVENT_NAMES } from '../../../../vendor/agentplace-a2ui/event-names.ts';
import { isRecord } from '../../../util/type-guards.ts';
import { SurfaceTool, createRenderSurfaceTool } from './render-surface.tool.ts';
import { assembleSurfaceContracts } from '../../builtin-catalog/assemble-surface-contracts.ts';
import { BUILTIN_SURFACE_CONTRACTS } from '../../builtin-catalog/index.ts';
import { TEXT_BLOCK } from '../../builtin-catalog/text-block.ts';
import { CHART } from '../../builtin-catalog/chart.ts';

async function fixture() {
  const state = new StateTree(new InMemoryStateBackend());
  const series = Array.from({ length: 3_000 }, (_, index) => index / 7);
  await state.sessions.get('session').content.append({
    messageId: 'one',
    role: 'assistant',
    type: 'component',
    componentName: 'Surface',
    props: {
      surfaceId: 'analysis',
      component: 'Chart',
      sourceProps: { title: 'Revenue', series },
      surfaceReplay: [
        {
          name: A2UI_EVENT_NAMES.createSurface,
          value: { surfaceId: 'analysis', catalogId: 'fixture' },
        },
        {
          name: A2UI_EVENT_NAMES.updateComponents,
          value: {
            surfaceId: 'analysis',
            components: [
              { id: 'root', component: 'Column', children: ['row'] },
              { id: 'row', component: 'Row', children: ['chart'] },
              { id: 'chart', component: 'Chart', title: 'Revenue', series },
            ],
          },
        },
      ],
    },
    fallbackText: 'Revenue by month',
  });
  return { state, series, reader: new SurfaceArtifactReader(state, 'session') };
}

test('discovers retained artifacts and reads descendants through a recreated reader', async () => {
  const { state, series } = await fixture();
  const reader = new SurfaceArtifactReader(state, 'session');
  const listed = await reader.list('revenue');
  assert.equal(listed.items[0].surfaceId, 'analysis');
  const result = await reader.resolve({
    surfaceId: 'analysis',
    revision: 1,
    nodeId: 'chart',
    propertyPath: ['series'],
  });
  assert.deepEqual(result.value, series);
  assert.deepEqual(
    await reader.resolve({
      surfaceId: 'analysis',
      contentId: 'one',
      nodeId: 'chart',
      propertyPath: ['series'],
    }),
    result,
  );
  await assert.rejects(
    reader.resolve({ surfaceId: 'analysis', contentId: 'foreign' }),
    /unavailable/,
  );
  await assert.rejects(
    new SurfaceArtifactReader(state, 'another-session').resolve({
      surfaceId: 'analysis',
      contentId: 'one',
    }),
    /unavailable/,
  );
  assert.deepEqual(await new SurfaceArtifactReader(state, 'another-session').list(), {
    items: [],
    hasMore: false,
    nextBeforeRevision: null,
  });
  await assert.rejects(reader.resolve({ surfaceId: 'analysis', revision: 2 }), /unavailable/);
  await assert.rejects(
    reader.resolve({ surfaceId: 'analysis', propertyPath: ['__proto__'] }),
    /Unsafe/,
  );
});

test('bounded inspection can reconstruct a large exact value without truncation', async () => {
  const { reader, series } = await fixture();
  const tool = new InspectSurfaceTool(reader, {});
  let fragment = '';
  let cursor: string | undefined;
  for (;;) {
    const result = await tool.execute(
      cursor
        ? { operation: 'read', cursor }
        : {
            operation: 'read',
            surfaceId: 'analysis',
            revision: 1,
            nodeId: 'chart',
            propertyPath: ['series'],
          },
    );
    assert.equal(typeof result.output, 'string');
    if (typeof result.output !== 'string') {
      throw new Error('Expected JSON');
    }
    const page: unknown = JSON.parse(result.output);
    assert.ok(isRecord(page));
    assert.equal(typeof page.fragment, 'string');
    fragment += page.fragment;
    if (page.nextCursor === null) {
      break;
    }
    assert.equal(typeof page.nextCursor, 'string');
    if (typeof page.nextCursor !== 'string') {
      throw new Error('Expected cursor');
    }
    cursor = page.nextCursor;
  }
  assert.deepEqual(JSON.parse(fragment), series);
  await assert.rejects(
    tool.execute({ operation: 'read', surfaceId: 'different', cursor }),
    /without changing/,
  );
});

test('canonical framing reuses inspected historical values as literal props', async () => {
  const { state, reader } = await fixture();
  const selection = {
    surfaceId: 'analysis',
    revision: 1,
    nodeId: 'chart',
    propertyPath: ['title'],
  };
  const original = await reader.resolve(selection);
  assert.equal(original.value, 'Revenue');
  const tool = new SurfaceTool({
    contract: TEXT_BLOCK,
    catalogId: 'fixture',
    stateTree: state,
    sessionKey: 'session',
  });
  const result = await tool.execute(
    {
      surfaceId: 'analysis',
      message: 'Here is the explanation.',
      highlight: original.value,
    },
    { toolCallId: 'canonical', runner: { state: undefined }, emitCustomEvent() {} },
  );
  assert.deepEqual(result.uiProps?.sourceProps, {
    message: 'Here is the explanation.',
    highlight: 'Revenue',
  });
  assert.deepEqual(await reader.resolve(selection), original);
});

async function uiStateFixture() {
  const state = new StateTree(new InMemoryStateBackend());
  await state.set('/sessions/session/uiState', { form: { name: 'Ada', agree: true } });
  await state.set('/sessions/other/uiState', { form: { name: 'Mallory' } });
  return { state, tool: new InspectSurfaceTool(new SurfaceArtifactReader(state, 'session'), {}) };
}

test('state returns the bound session ui state payload and never another session', async () => {
  const { tool } = await uiStateFixture();
  const result = await tool.execute({ operation: 'state' });
  assert.equal(result.output, '<ui_state>\n{"form":{"agree":true,"name":"Ada"}}\n</ui_state>');
  assert.ok(!String(result.output).includes('Mallory'));
});

test('state reports an empty session', async () => {
  const state = new StateTree(new InMemoryStateBackend());
  const tool = new InspectSurfaceTool(new SurfaceArtifactReader(state, 'session'), {});
  const result = await tool.execute({ operation: 'state' });
  assert.equal(result.output, 'No UI state is set for this session.');
});

test('state rejects other arguments', async () => {
  const { tool } = await uiStateFixture();
  await assert.rejects(
    tool.execute({ operation: 'state', surfaceId: 'analysis' }),
    /State accepts no other arguments/,
  );
  await assert.rejects(
    tool.execute({ operation: 'state', query: 'x' }),
    /State accepts no other arguments/,
  );
});

test('state read failure is a model-readable result, not a throw', async () => {
  const backend = new InMemoryStateBackend();
  backend.get = async () => {
    throw new Error('backend down');
  };
  const state = new StateTree(backend);
  const tool = new InspectSurfaceTool(new SurfaceArtifactReader(state, 'session'), {});
  const result = await tool.execute({ operation: 'state' });
  assert.match(String(result.output), /UI state is unavailable/);
});

async function storeRenderSurfaceScreen(
  state: StateTree,
  messageId: string,
  surfaceId: string,
  sections: Array<{ component: string; props: Record<string, unknown> }>,
): Promise<void> {
  const sets = assembleSurfaceContracts({}, BUILTIN_SURFACE_CONTRACTS);
  const tool = createRenderSurfaceTool({
    agentContracts: sets.agentContracts,
    builtinContracts: sets.builtinContracts,
    catalogId: 'fixture',
    mode: 'full',
  });
  const result = await tool.execute(
    { surfaceId, sections },
    { runner: { state: undefined }, toolCallId: messageId, emitCustomEvent: () => {} },
  );
  assert.ok(isRecord(result.uiProps));
  assert.equal(result.uiProps.component, 'SectionStack');
  await state.sessions.get('session').content.append({
    messageId,
    role: 'assistant',
    type: 'component',
    componentName: 'Surface',
    props: result.uiProps,
    fallbackText: '',
  });
}

test('lists a RenderSurface screen by the components its sections show', async () => {
  const state = new StateTree(new InMemoryStateBackend());
  const chart = {
    component: 'Chart',
    props: { chartType: 'bar', categories: ['Mon'], series: [{ label: 'Visits', values: [3] }] },
  };
  await storeRenderSurfaceScreen(state, 'one', 'visits', [chart]);
  await storeRenderSurfaceScreen(state, 'two', 'summary', [
    chart,
    { component: 'TextBlock', props: { message: 'Visits rose.' } },
  ]);
  const reader = new SurfaceArtifactReader(state, 'session');

  const all = await reader.list();
  assert.deepEqual(
    all.items.map(({ surfaceId, component }) => ({ surfaceId, component })),
    [
      { surfaceId: 'summary', component: 'Chart, TextBlock' },
      { surfaceId: 'visits', component: 'Chart' },
    ],
  );
  assert.deepEqual(
    (await reader.list('Chart')).items.map((item) => item.surfaceId),
    ['summary', 'visits'],
  );
  assert.deepEqual(
    (await reader.list('TextBlock')).items.map((item) => item.surfaceId),
    ['summary'],
  );
});

test('components returns the compact spec of each named component', async () => {
  const tool = new InspectSurfaceTool(null, { Chart: CHART });
  const result = await tool.execute({ operation: 'components', names: ['Chart'] });
  assert.match(String(result.output), /### Chart/);
  assert.match(String(result.output), /- chartType:/);
});

test('components reports unknown names with the valid list', async () => {
  const tool = new InspectSurfaceTool(null, { Chart: CHART });
  const result = await tool.execute({ operation: 'components', names: ['Chrat'] });
  assert.match(String(result.output), /Unknown component "Chrat"\. Valid: Chart/);
});

test('components without names says which names are needed', async () => {
  const tool = new InspectSurfaceTool(null, { Chart: CHART });
  const result = await tool.execute({ operation: 'components' });
  assert.strictEqual(
    result.output,
    'components needs names: one or more component names from the RenderSurface catalog.',
  );
});

test('screen operations say they are unavailable without a session store', async () => {
  const tool = new InspectSurfaceTool(null, { Chart: CHART });
  const result = await tool.execute({ operation: 'state' });
  assert.match(String(result.output), /not available/);
});
