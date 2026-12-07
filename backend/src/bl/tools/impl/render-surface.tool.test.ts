import { describe, it, mock } from 'node:test';
import assert from 'node:assert';
import { parse } from 'best-effort-json-parser';
import {
  RENDER_SURFACE_TOOL_NAME,
  SurfaceTool,
  createRenderSurfaceTool,
} from './render-surface.tool.ts';
import { assembleSurfaceContracts } from '../../builtin-catalog/assemble-surface-contracts.ts';
import { BUILTIN_SURFACE_CONTRACTS } from '../../builtin-catalog/index.ts';
import { ITEM_BOARD } from '../../builtin-catalog/__fixtures__/item-board.ts';
import {
  Agent,
  AgentState,
  StateTree,
  InMemoryStateBackend,
  ToolRegistry,
  type AgentRunner,
  type AgentRunnerHandle,
  type AgentRunnerRunOptions,
  type AgentStreamEvent,
  type AguiEvent,
  type ToolExecuteContext,
} from '../../agent/agent-library.ts';
import type { ComponentContract } from '../../../../vendor/agentplace-a2ui/contract-schema.ts';
import { A2UI_EVENT_NAMES } from '../../../../vendor/agentplace-a2ui/event-names.ts';
import { createSectionStackContract } from '../../builtin-catalog/section-stack.ts';
import { TEXT_BLOCK } from '../../builtin-catalog/text-block.ts';
import { CHART } from '../../builtin-catalog/chart.ts';
import {
  reduceSurfaceEvent,
  type ReducedSurface,
} from '../../../../vendor/agentplace-a2ui/surface-reduction.ts';
import { resolveSurface } from '../../../../vendor/agentplace-a2ui/walker.ts';
import { isRecord } from '../../../util/type-guards.ts';
import type { ToolModel } from '../../agent/agent-library.ts';
import { snapshotSurface } from '../../../ws/surface-carry-forward.ts';
import { scriptedModel } from '../../../../vendor/agent-library/test-utils/scripted-model.ts';
import type { SurfaceSnapshot } from '../../../types.ts';

function fixtureSurfaceSnapshot(
  isPopulated: boolean,
  sections: SurfaceSnapshot['sections'] = [],
): SurfaceSnapshot {
  return {
    isPopulated,
    renderContract: null,
    sections,
    visibleSections: sections,
  };
}

const CARD_FIXTURE: ComponentContract = {
  component: 'Card',
  purpose: 'Fixture card screen.',
  props: {
    question: { type: 'string', required: true, description: 'Question' },
  },
  publishes: {},
  actions: {
    submit: { context: {} },
  },
};

const TABLE_FIXTURE: ComponentContract = {
  component: 'Table',
  purpose: 'Fixture display-only screen.',
  props: {
    title: { type: 'string', required: true, description: 'Title' },
  },
  publishes: {},
  actions: {},
};

interface EmittedCustomEvent {
  name: string;
  value: unknown;
}

function makeCtx(): ToolExecuteContext & { emittedCustomEvents: EmittedCustomEvent[] } {
  const emittedCustomEvents: EmittedCustomEvent[] = [];
  return {
    runner: { state: undefined },
    toolCallId: 'test-1',
    emitCustomEvent: (name, value) => {
      emittedCustomEvents.push({ name, value });
    },
    emittedCustomEvents,
  };
}

describe('SurfaceTool.execute uiProps', () => {
  it('cancels its preview before final execution and refuses later chunks for that call', async () => {
    const tool = new SurfaceTool({ contract: stackContract(), catalogId: 'fixture' });
    const { emit, emitted } = collectEmits();
    const partial = {
      surfaceId: 'preview',
      sections: [
        { component: 'ProseFixture', props: { title: 'Useful heading' } },
        { component: 'Table', props: { title: 'writing' } },
      ],
    };
    const ctx = makeCtx();
    tool.streamPartialInput(partial, emit, { toolCallId: ctx.toolCallId });
    assert.ok(emitted.length > 0);
    ctx.abortSignal = AbortSignal.abort();
    await assert.rejects(tool.execute(partial, ctx), { name: 'AbortError' });
    assert.deepStrictEqual(ctx.emittedCustomEvents, [
      {
        name: A2UI_EVENT_NAMES.deleteSurface,
        value: { surfaceId: 'preview', previewToolCallId: ctx.toolCallId },
      },
    ]);
    const count = emitted.length;
    tool.streamPartialInput(partial, emit, { toolCallId: ctx.toolCallId });
    assert.equal(emitted.length, count);
  });
  it('does not publish a final surface when its defaults cannot be saved', async () => {
    const tree = new StateTree(new InMemoryStateBackend());
    const node = tree.sessions.get('session').uiState;
    const failure = mock.method(node, 'set', async () => {
      throw new Error('write failed');
    });
    const tool = new SurfaceTool({
      contract: TABLE_FIXTURE,
      catalogId: 'fixture',
      stateTree: tree,
      sessionKey: 'session',
    });
    const ctx = makeCtx();
    ctx.runner.state = AgentState.createTurn({ kernel: { conversationHistory: [] } });
    try {
      await assert.rejects(
        tool.execute(
          {
            surfaceId: 'screen',
            title: 'Answer',
            finishTurn: true,
            dataModel: { '/value': 'seed' },
          },
          ctx,
        ),
        /write failed/,
      );
      assert.deepStrictEqual(ctx.emittedCustomEvents, []);
    } finally {
      failure.mock.restore();
    }
  });
  it('keeps finishTurn out of emitted props, replay, and fallback text', async () => {
    const tool = new SurfaceTool({ contract: TABLE_FIXTURE, catalogId: 'fixture' });
    const ctx = makeCtx();
    const result = await tool.execute(
      { surfaceId: 'screen', title: 'Answer', finishTurn: true },
      ctx,
    );
    assert.doesNotMatch(JSON.stringify([result, ctx.emittedCustomEvents]), /finishTurn/);
  });

  it('throws for malformed completion intent and a missing event emitter', async () => {
    const tool = new SurfaceTool({ contract: TABLE_FIXTURE, catalogId: 'fixture' });
    const ctx = makeCtx();
    await assert.rejects(
      tool.execute({ surfaceId: 'screen', title: 'Answer', finishTurn: 'true' }, ctx),
      /finishTurn must be a boolean/,
    );
    assert.deepStrictEqual(ctx.emittedCustomEvents, []);
    await assert.rejects(
      tool.execute(
        { surfaceId: 'screen', title: 'Answer', finishTurn: true },
        {
          runner: { state: undefined },
          toolCallId: 'missing-emitter',
        },
      ),
      /unavailable.*emitting AG-UI/,
    );
  });
  it('retains saved values while hiding and restoring input sections through real renders', async () => {
    const stateTree = new StateTree(new InMemoryStateBackend());
    const entered = { surfaces: { screen: { signup: { email: 'visitor@example.com' } } } };
    await stateTree.sessions.get('session').uiState.set(entered);
    const surfaces = new Map<string, ReducedSurface>();
    const tool = new SurfaceTool({
      contract: stackContract(),
      catalogId: 'fixture:stack-v1',
      stateTree,
      sessionKey: 'session',
      getSurfaceSnapshot: (id) => snapshotSurface(surfaces.get(id)),
    });
    for (const showForm of [true, false, true]) {
      const ctx = makeCtx();
      ctx.runner.state = AgentState.createTurn({ kernel: { conversationHistory: [] } });
      const sections = [{ component: 'ProseFixture', props: { title: 'Answer' } }];
      await tool.execute(
        {
          surfaceId: 'screen',
          sections: showForm
            ? [...sections, { component: 'SignupFixture', props: { fields: [{ id: 'email' }] } }]
            : sections,
          chips: ['Continue'],
          dataModel: { signup: { email: 'model-default@example.com', name: '' } },
        },
        ctx,
      );
      for (const event of ctx.emittedCustomEvents) {
        reduceSurfaceEvent(surfaces, event.name, event.value);
      }
      const visible = resolveSurface(surfaces.get('screen'), {})?.children ?? [];
      assert.strictEqual(
        visible.some((node) => node.component === 'SignupFixture'),
        showForm,
      );
      assert.deepStrictEqual(stateTree.sessions.get('session').uiState.data, {
        surfaces: { screen: { signup: { email: 'visitor@example.com', name: '' } } },
      });
    }
  });

  it('carries pendingAction when present, and drops a stray voiceSummary arg', async () => {
    const tool = new SurfaceTool({ contract: CARD_FIXTURE, catalogId: 'fixture:card-v1' });
    const ctx = makeCtx();
    const result = await tool.execute(
      {
        surfaceId: 'card-1',
        question: 'Ready to book?',
        fallbackMarkdown: 'Ready to book?',
        voiceSummary: 'A stale caller may still send this; it must go nowhere.',
      },
      ctx,
    );
    assert.deepStrictEqual(result.uiProps, {
      surfaceId: 'card-1',
      component: 'Card',
      sourceProps: { question: 'Ready to book?' },
      surfaceReplay: ctx.emittedCustomEvents,
      pendingAction: { component: 'Card', label: 'card' },
    });
  });

  it('omits pendingAction when it does not apply', async () => {
    const tool = new SurfaceTool({ contract: TABLE_FIXTURE, catalogId: 'fixture:table-v1' });
    const ctx = makeCtx();
    const result = await tool.execute(
      {
        surfaceId: 'table-1',
        title: 'Menu',
        fallbackMarkdown: 'Menu',
      },
      ctx,
    );
    assert.deepStrictEqual(result.uiProps, {
      surfaceId: 'table-1',
      component: 'Table',
      sourceProps: { title: 'Menu' },
      surfaceReplay: ctx.emittedCustomEvents,
    });
  });

  it('persists the composed A2UI events in uiProps for session restore', async () => {
    const tool = new SurfaceTool({ contract: CARD_FIXTURE, catalogId: 'fixture:card-v1' });
    const ctx = makeCtx();
    const result = await tool.execute(
      {
        surfaceId: 'card-2',
        question: 'Ready to check out?',
        fallbackMarkdown: 'Ready to check out?',
      },
      ctx,
    );
    assert.deepStrictEqual(result.uiProps?.surfaceReplay, ctx.emittedCustomEvents);
    const update = ctx.emittedCustomEvents.find(
      (event) => event.name === A2UI_EVENT_NAMES.updateComponents,
    );
    assert.deepStrictEqual(update?.value, {
      surfaceId: 'card-2',
      toolCallId: ctx.toolCallId,
      components: [{ id: 'root', component: 'Card', question: 'Ready to check out?' }],
    });
  });
});

const PROSE_FIXTURE: ComponentContract = {
  component: 'ProseFixture',
  purpose: 'Prose fixture.',
  props: { title: { type: 'string', description: 'Title' } },
  publishes: {},
  actions: {},
};

const SIGNUP_FIXTURE: ComponentContract = {
  component: 'SignupFixture',
  purpose: 'Signup fixture.',
  props: {
    fields: { type: 'array', required: true, items: {}, description: 'Fields' },
  },
  publishes: { '/signup/{id}': { valueType: 'string' } },
  actions: { submit: { context: {} } },
};

function stackContract(): ComponentContract {
  return createSectionStackContract({
    ProseFixture: PROSE_FIXTURE,
    Table: TABLE_FIXTURE,
    SignupFixture: SIGNUP_FIXTURE,
  });
}

function collectEmits(): {
  emit: (name: string, value: unknown) => void;
  emitted: Array<{ name: string; value: unknown }>;
} {
  const emitted: Array<{ name: string; value: unknown }> = [];
  return { emit: (name, value) => emitted.push({ name, value }), emitted };
}

/**
 * The producer-side reality: providers emit tool input a few characters at a
 * time, so `surfaceId` is visible as a growing prefix long before it is final.
 * Mirrors `AgentService.maybeStreamPartialInput`, which best-effort-parses the
 * accumulated buffer on every delta.
 */
function streamCharacterDeltas(
  tool: SurfaceTool,
  json: string,
  emit: (name: string, value: unknown) => void,
  toolCallId: string,
  step = 4,
): void {
  for (let cut = step; cut <= json.length; cut += step) {
    tool.streamPartialInput(parse(json.slice(0, cut)), emit, { toolCallId });
  }
  tool.streamPartialInput(parse(json), emit, { toolCallId });
}

function emittedSurfaceIds(emitted: Array<{ name: string; value: unknown }>): string[] {
  const ids = new Set<string>();
  for (const event of emitted) {
    if (isRecord(event.value) && typeof event.value.surfaceId === 'string') {
      ids.add(event.value.surfaceId);
    }
  }
  return [...ids];
}

describe('SurfaceTool.wantsPartialInput', () => {
  it('opts out of per-delta parsing when the contract has no progressive composition', () => {
    const plain = new SurfaceTool({ contract: CARD_FIXTURE, catalogId: 'fixture:card-v1' });
    assert.strictEqual(plain.wantsPartialInput, false);
  });

  it('opts in when the contract composes partial input', () => {
    const stack = new SurfaceTool({ contract: stackContract(), catalogId: 'fixture:stack-v1' });
    assert.strictEqual(stack.wantsPartialInput, true);
  });
});

describe('SurfaceTool definition', () => {
  it('asks providers to stream its input as the model writes it', () => {
    const tool = new SurfaceTool({ contract: stackContract(), catalogId: 'fixture:stack-v1' });
    assert.strictEqual(tool.getDefinition().eagerInputStreaming, true);
  });
});

describe('SurfaceTool.streamPartialInput — character-level deltas', () => {
  it('never latches a truncated surfaceId, and still streams sections', () => {
    const tool = new SurfaceTool({ contract: stackContract(), catalogId: 'fixture:stack-v1' });
    const { emit, emitted } = collectEmits();
    const json = JSON.stringify({
      surfaceId: 'dessert-menu-1',
      sections: [
        { component: 'ProseFixture', props: { title: 'Starters' } },
        { component: 'Table', props: { title: 'Mains' } },
        { component: 'ProseFixture', props: { title: 'Desserts' } },
      ],
    });

    streamCharacterDeltas(tool, json, emit, 'call-chars');

    assert.deepStrictEqual(
      emittedSurfaceIds(emitted),
      ['dessert-menu-1'],
      'every emission must target the settled surfaceId, never a prefix of it',
    );
    const withSections = emitted.filter(
      (event) =>
        event.name.endsWith('updateComponents') &&
        isRecord(event.value) &&
        Array.isArray(event.value.components) &&
        event.value.components.length > 1,
    );
    assert.ok(
      withSections.length > 0,
      `at least one section must reach the screen, got ${JSON.stringify(emitted)}`,
    );
  });
});

describe('SurfaceTool.streamPartialInput — SectionStack progressive rendering', () => {
  it('emits createSurface exactly once, then sections one at a time as they complete', () => {
    const tool = new SurfaceTool({ contract: stackContract(), catalogId: 'fixture:stack-v1' });
    const { emit, emitted } = collectEmits();
    const toolCallId = 'call-1';

    tool.streamPartialInput({ surfaceId: 'stack-1', sections: [] }, emit, { toolCallId });
    assert.strictEqual(emitted.filter((e) => e.name.endsWith('createSurface')).length, 1);
    assert.strictEqual(emitted.length, 2, 'createSurface + initial frame updateComponents');
    const framePayload = emitted[1]?.value as { components: Array<{ id: string }> };
    assert.deepStrictEqual(
      framePayload.components.map((c) => c.id),
      ['root'],
    );

    tool.streamPartialInput(
      { surfaceId: 'stack-1', sections: [{ component: 'ProseFixture', props: {} }] },
      emit,
      { toolCallId },
    );
    assert.strictEqual(emitted.length, 2, 'a section with nothing readable yet emits nothing new');

    tool.streamPartialInput(
      {
        surfaceId: 'stack-1',
        sections: [
          { component: 'ProseFixture', props: { title: 'Hi' } },
          { component: 'Table', props: {} },
        ],
      },
      emit,
      { toolCallId },
    );
    assert.strictEqual(emitted.length, 3, 's0 becomes complete once s1 has started');
    assert.strictEqual(emitted.filter((e) => e.name.endsWith('createSurface')).length, 1);
    const secondUpdate = emitted[2]?.value as {
      components: Array<{ id: string; component: string; children?: string[] }>;
    };
    assert.deepStrictEqual(
      secondUpdate.components.map((c) => c.id),
      ['root', 'ProseFixture-0'],
      'a still-writing section with no readable prop is not emitted as a node',
    );
    assert.deepStrictEqual(secondUpdate.components[0]?.children, ['ProseFixture-0']);
    assert.strictEqual(secondUpdate.components[1]?.component, 'ProseFixture');
  });

  it('decodes stray \\uXXXX escapes in streamed section text', () => {
    const tool = new SurfaceTool({ contract: stackContract(), catalogId: 'fixture:stack-v1' });
    const { emit, emitted } = collectEmits();

    tool.streamPartialInput(
      {
        surfaceId: 'stack-esc',
        sections: [
          { component: 'ProseFixture', props: { title: 'from \\u00a3220 a week' } },
          { component: 'Table', props: { title: 'still writing' } },
        ],
      },
      emit,
      { toolCallId: 'call-esc' },
    );

    const update = emitted.at(-1)?.value as {
      components: Array<Record<string, unknown>>;
    };
    const prose = update.components.find((c) => c['component'] === 'ProseFixture');
    assert.strictEqual(prose?.['title'], 'from £220 a week');
  });

  it('a section with nothing readable yet is absent from the tree entirely — through the real walker', () => {
    const tool = new SurfaceTool({ contract: stackContract(), catalogId: 'fixture:stack-v1' });
    const { emit, emitted } = collectEmits();

    tool.streamPartialInput(
      {
        surfaceId: 'stack-2',
        sections: [
          { component: 'ProseFixture', props: { title: 'Hi' } },
          { component: 'Table', props: {} },
        ],
      },
      emit,
      { toolCallId: 'call-2' },
    );

    const surfaces = new Map<string, ReducedSurface>();
    for (const event of emitted) {
      reduceSurfaceEvent(surfaces, event.name, event.value);
    }
    const tree = resolveSurface(surfaces.get('stack-2'), {});
    assert.strictEqual(tree?.component, 'Column');
    assert.deepStrictEqual(
      tree?.children.map((c) => c.component),
      ['ProseFixture'],
      'only the complete section resolves to a real node',
    );
    assert.deepStrictEqual(
      tree?.danglingChildIds,
      [],
      'the still-writing section is omitted, not referenced as an unresolved child',
    );
  });

  it('a stack whose call never completes still gets the correct atomic render from execute()', async () => {
    const tool = new SurfaceTool({ contract: stackContract(), catalogId: 'fixture:stack-v1' });
    const { emit } = collectEmits();
    const toolCallId = 'call-3';

    tool.streamPartialInput(
      {
        surfaceId: 'stack-3',
        sections: [
          { component: 'ProseFixture', props: { title: 'Hi' } },
          { component: 'Table', props: { title: 'abandoned partial' } },
        ],
      },
      emit,
      { toolCallId },
    );

    const ctx = makeCtx();
    ctx.toolCallId = toolCallId;
    const result = await tool.execute(
      {
        surfaceId: 'stack-3',
        sections: [
          { component: 'ProseFixture', props: { title: 'Hi' } },
          { component: 'Table', props: { title: 'final' } },
        ],
        fallbackMarkdown: 'fb',
      },
      ctx,
    );

    const surfaces = new Map<string, ReducedSurface>();
    for (const event of ctx.emittedCustomEvents) {
      reduceSurfaceEvent(surfaces, event.name, event.value);
    }
    const tree = resolveSurface(surfaces.get('stack-3'), {});
    assert.strictEqual(typeof result.output, 'string');
    assert.ok(typeof result.output === 'string' && result.output.includes('stack-3'));
    assert.deepStrictEqual(
      tree?.children.map((c) => c.component),
      ['ProseFixture', 'Table'],
      'execute() is authoritative and renders both sections regardless of the abandoned partial pass',
    );
    assert.deepStrictEqual(tree?.danglingChildIds, []);
  });

  it('a non-SectionStack (single-component) contract streams no progressive UI', () => {
    const tool = new SurfaceTool({ contract: CARD_FIXTURE, catalogId: 'fixture:card-v1' });
    const { emit, emitted } = collectEmits();

    tool.streamPartialInput({ surfaceId: 'card-9', question: 'still typing' }, emit, {
      toolCallId: 'call-4',
    });

    assert.strictEqual(
      emitted.length,
      0,
      'no composePartial hook on this contract — no-op by design',
    );
  });

  it('re-emits when node content changes even though the node count does not', () => {
    const tool = new SurfaceTool({ contract: stackContract(), catalogId: 'fixture:stack-v1' });
    const { emit, emitted } = collectEmits();
    const toolCallId = 'call-content-dedupe';

    // Two sections; the second's presence settles the first.
    tool.streamPartialInput(
      {
        surfaceId: 's1',
        sections: [
          { component: 'ProseFixture', props: { title: 'Old' } },
          { component: 'ProseFixture', props: {} },
        ],
      },
      emit,
      { toolCallId },
    );
    // Same section COUNT, but the settled first section's content changed.
    tool.streamPartialInput(
      {
        surfaceId: 's1',
        sections: [
          { component: 'ProseFixture', props: { title: 'New' } },
          { component: 'ProseFixture', props: {} },
        ],
      },
      emit,
      { toolCallId },
    );

    const updates = emitted.filter((e) => e.name.endsWith('updateComponents'));
    const serialized = JSON.stringify(updates.at(-1)?.value ?? {});
    assert.ok(updates.length >= 2, `expected a second emission, got ${updates.length}`);
    assert.ok(serialized.includes('New'), 'latest emission must carry the changed content');
  });

  it('stays silent when a delta changes nothing settled', () => {
    const tool = new SurfaceTool({ contract: stackContract(), catalogId: 'fixture:stack-v1' });
    const { emit, emitted } = collectEmits();
    const toolCallId = 'call-noop-dedupe';
    const partial = {
      surfaceId: 's2',
      sections: [
        { component: 'ProseFixture', props: { title: 'A' } },
        { component: 'ProseFixture', props: {} },
      ],
    };
    tool.streamPartialInput(partial, emit, { toolCallId });
    const before = emitted.length;
    tool.streamPartialInput(structuredClone(partial), emit, { toolCallId });
    assert.strictEqual(emitted.length, before, 'identical settled content must not re-emit');
  });
});

describe('SurfaceTool — no voiceSummary param', () => {
  /** `getDefinition().parameters` is the AI SDK `jsonSchema()` wrapper — the
   *  raw schema hangs off `.jsonSchema`. */
  function schemaOf(tool: ToolModel): Record<string, unknown> {
    const wrapper: unknown = tool.getDefinition().parameters;
    if (!isRecord(wrapper)) {
      return {};
    }
    const raw = wrapper['jsonSchema'];
    return isRecord(raw) ? raw : {};
  }

  it('never offers or requires voiceSummary — rejected by the fact-driven voice design', () => {
    const tool = new SurfaceTool({ contract: CARD_FIXTURE, catalogId: 'fixture:card-v1' });
    const raw = schemaOf(tool);
    const properties = raw['properties'];
    assert.ok(isRecord(properties));
    assert.strictEqual('voiceSummary' in properties, false);
    const required = raw['required'];
    assert.ok(Array.isArray(required));
    assert.strictEqual(required.includes('voiceSummary'), false);
  });
});

describe('SurfaceTool.streamPartialInput — never demolishes a screen already up', () => {
  it('keeps legacy content atomic when its accepted Render identity is unavailable', () => {
    const tool = new SurfaceTool({
      contract: stackContract(),
      catalogId: 'fixture:stack-v1',
      // The visitor is already looking at this screen.
      getSurfaceSnapshot: () =>
        fixtureSurfaceSnapshot(true, [
          { component: 'ProseFixture', props: { title: 'Already here' } },
        ]),
    });
    const { emit, emitted } = collectEmits();

    tool.streamPartialInput(
      {
        surfaceId: 'stack-live',
        sections: [
          { component: 'ProseFixture', props: { title: 'Hi' } },
          { component: 'Table', props: { title: 'writing' } },
        ],
      },
      emit,
      { toolCallId: 'call-live' },
    );

    assert.strictEqual(
      emitted.length,
      0,
      'a replacement preview must identify the accepted Render it will replace',
    );
  });

  it('still streams progressively for a screen being built from nothing', () => {
    const tool = new SurfaceTool({
      contract: stackContract(),
      catalogId: 'fixture:stack-v1',
      getSurfaceSnapshot: () => fixtureSurfaceSnapshot(false),
    });
    const { emit, emitted } = collectEmits();

    tool.streamPartialInput({ surfaceId: 'stack-new', sections: [] }, emit, {
      toolCallId: 'call-new',
    });
    assert.ok(emitted.length > 0);
  });

  it('also preserves a legacy single-component root without accepted Render identity', () => {
    const surfaces = new Map<string, ReducedSurface>();
    surfaces.set('screen', {
      surfaceId: 'screen',
      catalogId: 'fixture:prose-v1',
      components: new Map([
        ['root', { id: 'root', component: 'ProseFixture', title: 'Already here' }],
      ]),
    });
    const tool = new SurfaceTool({
      contract: stackContract(),
      catalogId: 'fixture:stack-v1',
      getSurfaceSnapshot: (surfaceId) => snapshotSurface(surfaces.get(surfaceId)),
    });
    const { emit, emitted } = collectEmits();

    tool.streamPartialInput(
      {
        surfaceId: 'screen',
        sections: [
          { component: 'ProseFixture', props: { title: 'New' } },
          { component: 'Table', props: { title: 'writing' } },
        ],
      },
      emit,
      { toolCallId: 'call-single-root' },
    );

    assert.deepStrictEqual(snapshotSurface(surfaces.get('screen')), {
      isPopulated: true,
      renderContract: null,
      sections: [],
      visibleSections: [{ component: 'ProseFixture', props: { title: 'Already here' } }],
    });
    assert.deepStrictEqual(emitted, []);
    assert.strictEqual(surfaces.get('screen')?.components.get('root')?.component, 'ProseFixture');
  });

  it('uses one pre-call snapshot instead of suppressing its own later sections', () => {
    const surfaces = new Map<string, ReducedSurface>();
    let snapshotCount = 0;
    const tool = new SurfaceTool({
      contract: stackContract(),
      catalogId: 'fixture:stack-v1',
      getSurfaceSnapshot: (surfaceId) => {
        snapshotCount++;
        return snapshotSurface(surfaces.get(surfaceId));
      },
    });
    const emit = (name: string, value: unknown) => {
      reduceSurfaceEvent(surfaces, name, value);
    };
    const toolCallId = 'call-feedback';

    tool.streamPartialInput(
      {
        surfaceId: 'growing',
        sections: [
          { component: 'ProseFixture', props: { title: 'A' } },
          { component: 'Table', props: { title: 'B writing' } },
        ],
      },
      emit,
      { toolCallId },
    );
    assert.deepStrictEqual(
      resolveSurface(surfaces.get('growing'), {})?.children.map((child) => child.component),
      ['ProseFixture', 'Table'],
    );

    tool.streamPartialInput(
      {
        surfaceId: 'growing',
        sections: [
          { component: 'ProseFixture', props: { title: 'A' } },
          { component: 'Table', props: { title: 'B' } },
          { component: 'ProseFixture', props: { title: 'C writing' } },
        ],
      },
      emit,
      { toolCallId },
    );

    assert.deepStrictEqual(
      resolveSurface(surfaces.get('growing'), {})?.children.map((child) => child.component),
      ['ProseFixture', 'Table', 'ProseFixture'],
    );
    assert.strictEqual(snapshotCount, 1);
  });

  it('does not restore omitted input sections from either old or later snapshots', async () => {
    const surfaces = new Map<string, ReducedSurface>();
    surfaces.set('screen', {
      surfaceId: 'screen',
      catalogId: 'fixture:stack-v1',
      components: new Map([
        ['root', { id: 'root', component: 'Column', children: ['SignupFixture-email'] }],
        [
          'SignupFixture-email',
          {
            id: 'SignupFixture-email',
            component: 'SignupFixture',
            fields: [{ id: 'email', label: 'Original' }],
          },
        ],
      ]),
    });
    const tool = new SurfaceTool({
      contract: stackContract(),
      catalogId: 'fixture:stack-v1',
      getSurfaceSnapshot: (surfaceId) => snapshotSurface(surfaces.get(surfaceId)),
    });
    const toolCallId = 'call-stable-carry';

    tool.streamPartialInput(
      {
        surfaceId: 'screen',
        sections: [
          { component: 'ProseFixture', props: { title: 'Answer' } },
          { component: 'Table', props: { title: 'writing' } },
        ],
      },
      () => assert.fail('a populated surface must not emit progressive events'),
      { toolCallId },
    );
    surfaces.set('screen', {
      surfaceId: 'screen',
      catalogId: 'fixture:stack-v1',
      components: new Map([
        ['root', { id: 'root', component: 'Column', children: ['SignupFixture-phone'] }],
        [
          'SignupFixture-phone',
          {
            id: 'SignupFixture-phone',
            component: 'SignupFixture',
            fields: [{ id: 'phone', label: 'Later mutation' }],
          },
        ],
      ]),
    });
    const ctx = makeCtx();
    ctx.toolCallId = toolCallId;

    await tool.execute(
      {
        surfaceId: 'screen',
        sections: [{ component: 'ProseFixture', props: { title: 'Answer' } }],
        fallbackMarkdown: 'Answer',
      },
      ctx,
    );

    const resultSurfaces = new Map<string, ReducedSurface>();
    for (const event of ctx.emittedCustomEvents) {
      reduceSurfaceEvent(resultSurfaces, event.name, event.value);
    }
    const signup = resolveSurface(resultSurfaces.get('screen'), {})?.children.find(
      (child) => child.component === 'SignupFixture',
    );
    assert.strictEqual(signup, undefined);
  });

  it('captures one snapshot at execute when no partial hook ran', async () => {
    let snapshotCount = 0;
    const tool = new SurfaceTool({
      contract: stackContract(),
      catalogId: 'fixture:stack-v1',
      getSurfaceSnapshot: () => {
        snapshotCount++;
        return fixtureSurfaceSnapshot(false);
      },
    });

    await tool.execute(
      {
        surfaceId: 'atomic-only',
        sections: [{ component: 'ProseFixture', props: { title: 'Answer' } }],
        fallbackMarkdown: 'Answer',
      },
      makeCtx(),
    );

    assert.strictEqual(snapshotCount, 1);
  });

  it('does not reuse a provisional surface snapshot for a changed final id', async () => {
    const snapshotIds: string[] = [];
    const tool = new SurfaceTool({
      contract: stackContract(),
      catalogId: 'fixture:stack-v1',
      getSurfaceSnapshot: (surfaceId) => {
        snapshotIds.push(surfaceId);
        return fixtureSurfaceSnapshot(false);
      },
    });
    const { emit, emitted } = collectEmits();
    const toolCallId = 'call-id-change';
    const partialSections = [
      { component: 'ProseFixture', props: { title: 'A' } },
      { component: 'Table', props: { title: 'B writing' } },
    ];

    tool.streamPartialInput({ surfaceId: 'provisional', sections: partialSections }, emit, {
      toolCallId,
    });
    const provisionalEventCount = emitted.length;
    tool.streamPartialInput({ surfaceId: 'final', sections: partialSections }, emit, {
      toolCallId,
    });
    assert.strictEqual(emitted.length, provisionalEventCount);

    const ctx = makeCtx();
    ctx.toolCallId = toolCallId;
    await tool.execute(
      {
        surfaceId: 'final',
        sections: [{ component: 'ProseFixture', props: { title: 'Final' } }],
        fallbackMarkdown: 'Final',
      },
      ctx,
    );

    assert.deepStrictEqual(snapshotIds, ['provisional', 'final']);
    assert.deepStrictEqual(ctx.emittedCustomEvents[0], {
      name: A2UI_EVENT_NAMES.deleteSurface,
      value: { surfaceId: 'provisional', previewToolCallId: 'call-id-change' },
    });
    assert.ok(
      ctx.emittedCustomEvents
        .slice(1)
        .every((event) => isRecord(event.value) && event.value['surfaceId'] === 'final'),
    );
  });

  it('removes a new progressive surface when final validation fails', async () => {
    const tool = new SurfaceTool({
      contract: stackContract(),
      catalogId: 'fixture:stack-v1',
      getSurfaceSnapshot: () => fixtureSurfaceSnapshot(false),
    });
    const { emit, emitted } = collectEmits();
    const toolCallId = 'call-invalid-new';
    tool.streamPartialInput(
      {
        surfaceId: 'broken',
        sections: [
          { component: 'ProseFixture', props: { title: 'Visible too early' } },
          { component: 'Table', props: { title: 'writing' } },
        ],
      },
      emit,
      { toolCallId },
    );
    assert.ok(emitted.some((event) => event.name === A2UI_EVENT_NAMES.updateComponents));
    const ctx = makeCtx();
    ctx.toolCallId = toolCallId;

    await assert.rejects(
      tool.execute({ surfaceId: 'broken', sections: [], fallbackMarkdown: '' }, ctx),
      /Cannot render SectionStack/,
    );
    assert.deepStrictEqual(ctx.emittedCustomEvents, [
      {
        name: A2UI_EVENT_NAMES.deleteSurface,
        value: { surfaceId: 'broken', previewToolCallId: 'call-invalid-new' },
      },
    ]);
  });

  it('removes a new progressive surface when contract validation throws', async () => {
    const contract = stackContract();
    contract.validateProps = () => {
      throw new Error('validation exploded');
    };
    const tool = new SurfaceTool({
      contract,
      catalogId: 'fixture:stack-v1',
      getSurfaceSnapshot: () => fixtureSurfaceSnapshot(false),
    });
    const { emit } = collectEmits();
    const toolCallId = 'call-throw-new';
    tool.streamPartialInput(
      {
        surfaceId: 'throwing',
        sections: [
          { component: 'ProseFixture', props: { title: 'Visible too early' } },
          { component: 'Table', props: { title: 'writing' } },
        ],
      },
      emit,
      { toolCallId },
    );
    const ctx = makeCtx();
    ctx.toolCallId = toolCallId;

    await assert.rejects(
      tool.execute(
        {
          surfaceId: 'throwing',
          sections: [{ component: 'ProseFixture', props: { title: 'Final' } }],
          fallbackMarkdown: '',
        },
        ctx,
      ),
      /validation exploded/,
    );
    assert.deepStrictEqual(ctx.emittedCustomEvents, [
      {
        name: A2UI_EVENT_NAMES.deleteSurface,
        value: { surfaceId: 'throwing', previewToolCallId: 'call-throw-new' },
      },
    ]);
  });

  it('leaves a populated screen untouched when final validation fails', async () => {
    const tool = new SurfaceTool({
      contract: stackContract(),
      catalogId: 'fixture:stack-v1',
      getSurfaceSnapshot: () => fixtureSurfaceSnapshot(true),
    });
    const { emit, emitted } = collectEmits();
    const toolCallId = 'call-invalid-final';
    tool.streamPartialInput(
      {
        surfaceId: 'screen',
        sections: [
          { component: 'ProseFixture', props: { title: 'New' } },
          { component: 'Table', props: { title: 'writing' } },
        ],
      },
      emit,
      { toolCallId },
    );
    const ctx = makeCtx();
    ctx.toolCallId = toolCallId;

    await assert.rejects(
      tool.execute({ surfaceId: 'screen', sections: [], fallbackMarkdown: '' }, ctx),
      /sections must be a non-empty array/,
    );

    assert.deepStrictEqual(emitted, []);
    assert.deepStrictEqual(ctx.emittedCustomEvents, []);
  });
});

describe('SurfaceTool.execute — surface.rendered log', () => {
  it('reports why streaming did not happen', async () => {
    const lines: string[] = [];
    const restore = mock.method(console, 'log', (line: string) => void lines.push(String(line)));
    try {
      const tool = new SurfaceTool({ contract: stackContract(), catalogId: 'fixture:stack-v1' });
      const ctx = makeCtx();
      await tool.execute(
        { surfaceId: 'quiet-1', sections: [{ component: 'ProseFixture', props: { title: 'T' } }] },
        ctx,
      );
      const rendered = lines.find((line) => line.includes('surface.rendered'));
      assert.ok(rendered, 'surface.rendered must be logged');
      assert.ok(rendered.includes('"progressive":"skipped:no-ticks"'), rendered);
      assert.ok(rendered.includes('"toolCallId":"test-1"'), rendered);
    } finally {
      restore.mock.restore();
    }
  });

  it('does not report streamed when only the empty frame went out', async () => {
    const lines: string[] = [];
    const restore = mock.method(console, 'log', (line: string) => void lines.push(String(line)));
    try {
      const tool = new SurfaceTool({ contract: stackContract(), catalogId: 'fixture:stack-v1' });
      const { emit, emitted } = collectEmits();
      const toolCallId = 'call-frame-only';
      tool.streamPartialInput({ surfaceId: 'frame-1', sections: [] }, emit, { toolCallId });
      assert.ok(emitted.length > 0, 'the frame itself did go out');

      const ctx = makeCtx();
      ctx.toolCallId = toolCallId;
      await tool.execute(
        {
          surfaceId: 'frame-1',
          sections: [{ component: 'ProseFixture', props: { title: 'T' } }],
          fallbackMarkdown: 'T',
        },
        ctx,
      );

      const rendered = lines.find((line) => line.includes('surface.rendered'));
      assert.ok(rendered, 'surface.rendered must be logged');
      assert.ok(rendered.includes('"progressive":"skipped:frame-only"'), rendered);
    } finally {
      restore.mock.restore();
    }
  });

  it('reports streamed once a settled section reached the screen', async () => {
    const lines: string[] = [];
    const restore = mock.method(console, 'log', (line: string) => void lines.push(String(line)));
    try {
      const tool = new SurfaceTool({ contract: stackContract(), catalogId: 'fixture:stack-v1' });
      const { emit } = collectEmits();
      const toolCallId = 'call-streamed';
      const sections = [
        { component: 'ProseFixture', props: { title: 'Starters' } },
        { component: 'Table', props: { title: 'Mains' } },
      ];
      streamCharacterDeltas(
        tool,
        JSON.stringify({ surfaceId: 'streamed-1', sections }),
        emit,
        toolCallId,
      );

      const ctx = makeCtx();
      ctx.toolCallId = toolCallId;
      await tool.execute({ surfaceId: 'streamed-1', sections, fallbackMarkdown: 'Menu' }, ctx);

      const rendered = lines.find((line) => line.includes('surface.rendered'));
      assert.ok(rendered, 'surface.rendered must be logged');
      assert.ok(rendered.includes('"progressive":"streamed"'), rendered);
    } finally {
      restore.mock.restore();
    }
  });

  it('does not report streamed for a final surfaceId that never itself streamed', async () => {
    const lines: string[] = [];
    const restore = mock.method(console, 'log', (line: string) => void lines.push(String(line)));
    try {
      const tool = new SurfaceTool({ contract: stackContract(), catalogId: 'fixture:stack-v1' });
      const { emit } = collectEmits();
      const toolCallId = 'call-mismatched-final';
      tool.streamPartialInput(
        {
          surfaceId: 'provisional-x',
          sections: [
            { component: 'ProseFixture', props: { title: 'A' } },
            { component: 'Table', props: { title: 'writing' } },
          ],
        },
        emit,
        { toolCallId },
      );
      const ctx = makeCtx();
      ctx.toolCallId = toolCallId;

      await tool.execute(
        {
          surfaceId: 'final-y',
          sections: [{ component: 'ProseFixture', props: { title: 'Final' } }],
          fallbackMarkdown: 'Final',
        },
        ctx,
      );

      const rendered = lines.find((line) => line.includes('"surfaceId":"final-y"'));
      assert.ok(rendered, 'surface.rendered for final-y must be logged');
      assert.ok(
        !rendered.includes('"progressive":"streamed"'),
        `final-y never streamed itself, but got: ${rendered}`,
      );
      assert.ok(rendered.includes('"progressive":"skipped:no-ticks"'), rendered);
      assert.ok(rendered.includes(`"toolCallId":"${toolCallId}"`), rendered);
    } finally {
      restore.mock.restore();
    }
  });
});

interface DeferredSignal {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function deferredSignal(): DeferredSignal {
  let resolvePromise: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve: () => resolvePromise?.(),
  };
}

class ControlledPartialRunner implements AgentRunner {
  readonly #toolName: string;
  readonly #chunks: readonly string[];
  readonly #releaseSecondChunk: Promise<void>;
  readonly #releaseFinalChunk: Promise<void>;

  constructor(params: {
    toolName: string;
    chunks: readonly string[];
    releaseSecondChunk: Promise<void>;
    releaseFinalChunk: Promise<void>;
  }) {
    this.#toolName = params.toolName;
    this.#chunks = params.chunks;
    this.#releaseSecondChunk = params.releaseSecondChunk;
    this.#releaseFinalChunk = params.releaseFinalChunk;
  }

  async runStream(_options: AgentRunnerRunOptions): Promise<AgentRunnerHandle> {
    const toolName = this.#toolName;
    const chunks = this.#chunks;
    const releaseSecondChunk = this.#releaseSecondChunk;
    const releaseFinalChunk = this.#releaseFinalChunk;
    const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
      yield { type: 'model-step-start', stepIndex: 0 };
      yield { type: 'tool-input-start', toolCallId: 'controlled-call', toolName };
      yield { type: 'tool-input-delta', toolCallId: 'controlled-call', delta: chunks[0] ?? '' };
      await releaseSecondChunk;
      yield { type: 'tool-input-delta', toolCallId: 'controlled-call', delta: chunks[1] ?? '' };
      await releaseFinalChunk;
      yield { type: 'tool-input-delta', toolCallId: 'controlled-call', delta: chunks[2] ?? '' };
      yield { type: 'tool-input-end', toolCallId: 'controlled-call' };
      yield { type: 'model-step-end', stepIndex: 0, finishReason: 'stop' };
      yield { type: 'finish', finishReason: 'stop' };
    })();
    return { events, done: Promise.resolve({}) };
  }
}

function controlledPartialChunks(): string[] {
  const input = {
    surfaceId: 'controlled-stack',
    sections: [
      { component: 'ProseFixture', props: { title: `A${'a'.repeat(320)}` } },
      { component: 'Table', props: { title: `B${'b'.repeat(320)}` } },
      { component: 'ProseFixture', props: { title: `C${'c'.repeat(320)}` } },
    ],
  };
  const full = JSON.stringify(input);
  const secondSection = full.indexOf('Bbbbb');
  const thirdSection = full.indexOf('Ccccc');
  assert.ok(secondSection > 0 && thirdSection > secondSection);
  const firstBoundary = secondSection + 170;
  const secondBoundary = thirdSection + 170;
  const chunks = [
    full.slice(0, firstBoundary),
    full.slice(firstBoundary, secondBoundary),
    full.slice(secondBoundary),
  ];
  for (const chunk of chunks) {
    assert.ok(chunk.length >= 150, 'every controlled delta must cross the parse threshold');
  }
  return chunks;
}

function isCustomEvent(event: AguiEvent): event is AguiEvent & {
  type: 'CUSTOM';
  name: string;
  value: unknown;
} {
  return event.type === 'CUSTOM';
}

describe('SurfaceTool progressive rendering — AgentService integration', () => {
  for (const accept of [false, true]) {
    it(`reveals chart values before the remaining input and ${accept ? 'accepts the complete result' : 'restores the previous chart on validation failure'}`, {
      timeout: 5_000,
    }, async () => {
      const surfaces = new Map<string, ReducedSurface>();
      const emit = (name: string, value: unknown) => {
        reduceSurfaceEvent(surfaces, name, value, 'chart-response');
      };
      const tool = new SurfaceTool({
        contract: CHART,
        catalogId: 'fixture',
        getSurfaceSnapshot: (id) => snapshotSurface(surfaces.get(id)),
      });
      const input = {
        surfaceId: 'chart',
        chartType: 'bar',
        title: 'Monthly orders',
        categories: ['January', 'February', 'March'],
        series: [{ label: 'Orders', values: [120, 24, 36] }],
      };
      await tool.execute(
        { ...input, title: 'Previous chart' },
        { ...makeCtx(), toolCallId: 'previous-chart', emitCustomEvent: emit },
      );
      const previous = surfaces.get('chart');
      const first = deferredSignal();
      const second = deferredSignal();
      const agent = new Agent({
        model: scriptedModel([]),
        runner: new ControlledPartialRunner({
          toolName: tool.getName(),
          chunks: [
            '{"surfaceId":"chart","chartType":"bar","title":"Monthly orders',
            '","categories":["January","February","March"],"series":[{"label":"Orders","values":[120,24,3',
            '6]}]}',
          ],
          releaseSecondChunk: first.promise,
          releaseFinalChunk: second.promise,
        }),
        systemInstruction: 'Controlled chart streaming fixture.',
        toolRegistry: new ToolRegistry([tool]),
      });
      let sawHeading = false;
      let sawPoints = false;
      const handle = await agent.runHandle({ query: 'update the chart' });
      for await (const event of handle.agui) {
        if (!isCustomEvent(event)) {
          continue;
        }
        emit(event.name, event.value);
        const props = resolveSurface(surfaces.get('chart'), {})?.props;
        if (props?.title === input.title && !props.series) {
          sawHeading = true;
          first.resolve();
        }
        if (props?.title === input.title && props.series) {
          assert.deepStrictEqual(props.series, [{ label: 'Orders', values: [120, 24] }]);
          assert.deepStrictEqual(props.categories, ['January', 'February']);
          sawPoints = true;
          second.resolve();
        }
      }
      assert.equal((await handle.done).status, 'ok');
      assert.ok(sawHeading && sawPoints);
      const ctx = { ...makeCtx(), toolCallId: 'controlled-call', emitCustomEvent: emit };
      if (accept) {
        await tool.execute(input, ctx);
        assert.deepStrictEqual(
          resolveSurface(surfaces.get('chart'), {})?.props.series,
          input.series,
        );
        assert.deepStrictEqual(
          resolveSurface(surfaces.get('chart'), {})?.props.categories,
          input.categories,
        );
      } else {
        await assert.rejects(tool.execute({ ...input, series: 'invalid' }, ctx));
        assert.equal(surfaces.get('chart'), previous);
      }
    });
  }

  for (const composed of [false, true]) {
    for (const updating of [false, true]) {
      it(`reveals growing text before receiving the rest of the arguments (stack=${composed}, update=${updating})`, {
        timeout: 5_000,
      }, async () => {
        const surfaces = new Map<string, ReducedSurface>();
        if (updating) {
          reduceSurfaceEvent(
            surfaces,
            A2UI_EVENT_NAMES.createSurface,
            {
              surfaceId: 'reading',
              catalogId: 'fixture',
            },
            'prior-response',
          );
          reduceSurfaceEvent(
            surfaces,
            A2UI_EVENT_NAMES.updateComponents,
            {
              surfaceId: 'reading',
              toolCallId: 'prior-render',
              components: [{ id: 'root', component: 'TextBlock', body: 'Previous answer' }],
            },
            'prior-response',
          );
        }
        const previous = surfaces.get('reading');
        const contract = composed
          ? createSectionStackContract({ TextBlock: TEXT_BLOCK })
          : TEXT_BLOCK;
        const tool = new SurfaceTool({
          contract,
          catalogId: 'fixture',
          getSurfaceSnapshot: (id) => snapshotSurface(surfaces.get(id)),
        });
        const first = deferredSignal();
        const second = deferredSignal();
        const opening = composed
          ? '{"surfaceId":"reading","sections":[{"component":"TextBlock","props":{"body":"Hello'
          : '{"surfaceId":"reading","body":"Hello';
        const chunks = [opening, ', visitor', composed ? '"}}]}' : '"}'];
        const agent = new Agent({
          model: scriptedModel([]),
          runner: new ControlledPartialRunner({
            toolName: tool.getName(),
            chunks,
            releaseSecondChunk: first.promise,
            releaseFinalChunk: second.promise,
          }),
          systemInstruction: 'Controlled text streaming fixture.',
          toolRegistry: new ToolRegistry([tool]),
        });
        const observed: unknown[] = [];
        const handle = await agent.runHandle({ query: 'explain' });
        for await (const event of handle.agui) {
          if (!isCustomEvent(event)) continue;
          reduceSurfaceEvent(surfaces, event.name, event.value, 'current-response');
          const tree = resolveSurface(surfaces.get('reading'), {});
          const body = composed ? tree?.children[0]?.props.body : tree?.props.body;
          if (body === 'Hello') {
            observed.push(body);
            first.resolve();
          }
          if (body === 'Hello, visitor') {
            observed.push(body);
            second.resolve();
          }
        }
        assert.equal((await handle.done).status, 'ok');
        assert.ok(observed.includes('Hello'));
        assert.ok(observed.includes('Hello, visitor'));
        // This runner never executes the tool: its preview remains unaccepted.
        reduceSurfaceEvent(surfaces, A2UI_EVENT_NAMES.deleteSurface, {
          surfaceId: 'reading',
          previewToolCallId: 'controlled-call',
        });
        assert.equal(surfaces.get('reading'), previous);
      });
    }
  }

  it('restores the accepted page if final text validation fails', async () => {
    const surfaces = new Map<string, ReducedSurface>();
    const emit = (name: string, value: unknown) => {
      reduceSurfaceEvent(surfaces, name, value, 'response');
    };
    const tool = new SurfaceTool({
      contract: TEXT_BLOCK,
      catalogId: 'fixture',
      getSurfaceSnapshot: (id) => snapshotSurface(surfaces.get(id)),
    });
    await tool.execute(
      { surfaceId: 's', message: 'Accepted' },
      {
        ...makeCtx(),
        toolCallId: 'accepted',
        emitCustomEvent: emit,
      },
    );
    const accepted = surfaces.get('s');
    tool.streamPartialInput({ surfaceId: 's', message: 'Partial' }, emit, { toolCallId: 'next' });
    assert.equal(surfaces.get('s')?.components.get('root')?.message, 'Partial');
    await assert.rejects(
      tool.execute(
        { surfaceId: 's', message: 42 },
        {
          ...makeCtx(),
          toolCallId: 'next',
          emitCustomEvent: emit,
        },
      ),
    );
    assert.equal(surfaces.get('s'), accepted);
  });

  it('keeps an accepted composition while the writing section has nothing renderable', async () => {
    const surfaces = new Map<string, ReducedSurface>();
    const emitted: string[] = [];
    const emit = (name: string, value: unknown) => {
      emitted.push(name);
      reduceSurfaceEvent(surfaces, name, value, 'response');
    };
    const tool = new SurfaceTool({
      contract: stackContract(),
      catalogId: 'fixture:stack-v1',
      getSurfaceSnapshot: (id) => snapshotSurface(surfaces.get(id)),
    });
    await tool.execute(
      { surfaceId: 's', sections: [{ component: 'ProseFixture', props: { title: 'Accepted' } }] },
      { ...makeCtx(), toolCallId: 'accepted', emitCustomEvent: emit },
    );
    const accepted = surfaces.get('s');
    const acceptedEvents = emitted.length;

    tool.streamPartialInput(
      { surfaceId: 's', sections: [{ component: 'Table', props: {} }] },
      emit,
      { toolCallId: 'next' },
    );

    assert.equal(emitted.length, acceptedEvents);
    assert.equal(surfaces.get('s'), accepted);
  });

  it('keeps emitting later sections after the first progressive event reaches session state', {
    timeout: 5_000,
  }, async () => {
    const surfaces = new Map<string, ReducedSurface>();
    let snapshotCount = 0;
    const tool = new SurfaceTool({
      contract: stackContract(),
      catalogId: 'fixture:stack-v1',
      getSurfaceSnapshot: (surfaceId) => {
        snapshotCount++;
        return snapshotSurface(surfaces.get(surfaceId));
      },
    });
    const firstSectionPresented = deferredSignal();
    const secondSectionPresented = deferredSignal();
    const chunks = controlledPartialChunks();
    const agent = new Agent({
      model: scriptedModel([]),
      runner: new ControlledPartialRunner({
        toolName: tool.getName(),
        chunks,
        releaseSecondChunk: firstSectionPresented.promise,
        releaseFinalChunk: secondSectionPresented.promise,
      }),
      systemInstruction: 'Controlled progressive surface integration fixture.',
      toolRegistry: new ToolRegistry([tool]),
    });

    const handle = await agent.runHandle({ query: 'render the fixture' });
    for await (const event of handle.agui) {
      if (!isCustomEvent(event)) {
        continue;
      }
      reduceSurfaceEvent(surfaces, event.name, event.value);
      const childCount = resolveSurface(surfaces.get('controlled-stack'), {})?.children.length ?? 0;
      if (childCount >= 1) {
        firstSectionPresented.resolve();
      }
      if (childCount >= 2) {
        secondSectionPresented.resolve();
      }
    }
    const outcome = await handle.done;

    assert.strictEqual(outcome.status, 'ok');
    assert.deepStrictEqual(
      resolveSurface(surfaces.get('controlled-stack'), {})?.children.map(
        (child) => child.component,
      ),
      ['ProseFixture', 'Table', 'ProseFixture'],
    );
    assert.strictEqual(snapshotCount, 1);
  });
});

describe('createRenderSurfaceTool', () => {
  const CHART_PROPS = {
    chartType: 'bar',
    categories: ['Mon', 'Tue'],
    series: [{ label: 'Visits', values: [3, 5] }],
  };

  function renderSurfaceTool(): SurfaceTool {
    const sets = assembleSurfaceContracts({ Card: CARD_FIXTURE }, BUILTIN_SURFACE_CONTRACTS);
    return createRenderSurfaceTool({
      agentContracts: sets.agentContracts,
      builtinContracts: sets.builtinContracts,
      catalogId: 'fixture',
      mode: 'full',
    });
  }

  it('renders a single chart section as a Column-rooted section stack', async () => {
    const tool = renderSurfaceTool();
    const ctx = makeCtx();
    const result = await tool.execute(
      { surfaceId: 'answer', sections: [{ component: 'Chart', props: CHART_PROPS }] },
      ctx,
    );

    assert.equal(tool.getName(), RENDER_SURFACE_TOOL_NAME);
    assert.deepStrictEqual(
      ctx.emittedCustomEvents.map((event) => event.name),
      [A2UI_EVENT_NAMES.createSurface, A2UI_EVENT_NAMES.updateComponents],
    );
    const update = ctx.emittedCustomEvents[1]?.value;
    assert.ok(isRecord(update));
    assert.deepStrictEqual(update.components, [
      { id: 'root', component: 'Column', children: ['Chart-0'] },
      { id: 'Chart-0', component: 'Chart', ...CHART_PROPS },
    ]);
    assert.ok(isRecord(result.uiProps));
    assert.equal(result.uiProps.component, 'SectionStack');
  });

  it("streams an authored contract's items progressively and renders its composed tree in the stack", async () => {
    const sets = assembleSurfaceContracts({ ItemBoard: ITEM_BOARD }, BUILTIN_SURFACE_CONTRACTS);
    const tool = createRenderSurfaceTool({
      agentContracts: sets.agentContracts,
      builtinContracts: sets.builtinContracts,
      catalogId: 'fixture',
      mode: 'full',
    });
    const board = {
      title: 'Breakfast',
      items: [
        { title: 'Espresso', value: '€2.50' },
        { title: 'Croissant', value: '€3.20' },
        { title: 'Porridge', value: '€5.00' },
      ],
    };
    const input = { surfaceId: 'menu', sections: [{ component: 'ItemBoard', props: board }] };
    const { emit, emitted } = collectEmits();
    streamCharacterDeltas(tool, JSON.stringify(input), emit, 'menu-call');

    const itemCounts = emitted
      .filter((event) => event.name === A2UI_EVENT_NAMES.updateComponents)
      .map((event) => {
        const components = isRecord(event.value) ? event.value.components : [];
        return Array.isArray(components)
          ? components.filter((node) => isRecord(node) && node.component === 'ItemBoardItem').length
          : 0;
      });
    assert.ok(
      itemCounts.every((count, index) => index === 0 || count >= (itemCounts[index - 1] ?? 0)),
      `item counts never decrease: ${itemCounts.join(',')}`,
    );
    assert.deepStrictEqual([...new Set(itemCounts)], [0, 1, 2]);

    const ctx = makeCtx();
    await tool.execute(input, { ...ctx, toolCallId: 'menu-call' });
    const update = ctx.emittedCustomEvents.find(
      (event) => event.name === A2UI_EVENT_NAMES.updateComponents,
    )?.value;
    assert.ok(isRecord(update));
    assert.deepStrictEqual(update.components, [
      { id: 'root', component: 'Column', children: ['ItemBoard-0'] },
      { ...board, id: 'ItemBoard-0', component: 'ItemBoard', children: ['ItemBoard-0/root'] },
      {
        id: 'ItemBoard-0/root',
        component: 'Column',
        children: [
          'ItemBoard-0/header',
          'ItemBoard-0/item-0',
          'ItemBoard-0/item-1',
          'ItemBoard-0/item-2',
        ],
      },
      { id: 'ItemBoard-0/header', component: 'ItemBoardHeader', title: 'Breakfast' },
      { id: 'ItemBoard-0/item-0', component: 'ItemBoardItem', title: 'Espresso', value: '€2.50' },
      { id: 'ItemBoard-0/item-1', component: 'ItemBoardItem', title: 'Croissant', value: '€3.20' },
      { id: 'ItemBoard-0/item-2', component: 'ItemBoardItem', title: 'Porridge', value: '€5.00' },
    ]);
  });

  it('renders sections sent as a JSON string exactly like the array', async () => {
    const sections = [{ component: 'Chart', props: CHART_PROPS }];
    const fromArray = makeCtx();
    await renderSurfaceTool().execute({ surfaceId: 'answer', sections }, fromArray);
    const fromString = makeCtx();
    const result = await renderSurfaceTool().execute(
      { surfaceId: 'answer', sections: JSON.stringify(sections) },
      fromString,
    );

    assert.deepStrictEqual(fromString.emittedCustomEvents, fromArray.emittedCustomEvents);
    assert.ok(isRecord(result.uiProps));
    assert.ok(isRecord(result.uiProps.sourceProps));
    assert.deepStrictEqual(result.uiProps.sourceProps.sections, sections);
  });

  it('keeps rejecting sections strings that are not a non-empty JSON array', async () => {
    for (const sections of ['', 'Chart', '[]', '{"component":"Chart"}', '[{"component":']) {
      await assert.rejects(
        renderSurfaceTool().execute({ surfaceId: 'answer', sections }, makeCtx()),
        /sections must be a non-empty array/,
        JSON.stringify(sections),
      );
    }
  });

  it('streams a preview once a stringified sections value is complete', () => {
    const tool = renderSurfaceTool();
    const emitted: EmittedCustomEvent[] = [];
    const emit = (name: string, value: unknown) => emitted.push({ name, value });
    const text = { component: 'TextBlock', props: { message: 'Hello there' } };
    tool.streamPartialInput({ surfaceId: 'answer', sections: JSON.stringify([text, text]) }, emit, {
      toolCallId: 'stringified',
    });

    const update = emitted.find((event) => event.name === A2UI_EVENT_NAMES.updateComponents);
    assert.ok(update && isRecord(update.value) && Array.isArray(update.value.components));
    assert.ok(
      update.value.components.some((node) => isRecord(node) && node.component === 'TextBlock'),
    );
  });

  it('accepts numeric Form columns and emits them as the declared string', async () => {
    const ctx = makeCtx();
    await renderSurfaceTool().execute(
      {
        surfaceId: 'contact',
        sections: [
          {
            component: 'Form',
            props: { fields: [{ id: 'name', label: 'Name', kind: 'text' }], columns: 1 },
          },
        ],
      },
      ctx,
    );

    const update = ctx.emittedCustomEvents[1]?.value;
    assert.ok(isRecord(update) && Array.isArray(update.components));
    const form = update.components.find((node) => isRecord(node) && node.component === 'Form');
    assert.ok(isRecord(form));
    assert.equal(form.columns, '1');
  });

  it('lists agent and builtin components in its description, never the stack itself', () => {
    const description = renderSurfaceTool().getDescription();
    assert.match(description, /### Card\n/);
    assert.match(description, /### Chart\n/);
    assert.doesNotMatch(description, /### SectionStack/);
  });

  it('asks the model to write surfaceId first and sections in reading order', () => {
    assert.match(
      renderSurfaceTool().getDescription(),
      /Write surfaceId first, then sections in reading order, so the screen can appear while you write\./,
    );
  });

  it('lists surfaceId as the first schema property', () => {
    const schema = renderSurfaceTool().getParametersSchema();
    assert.ok('jsonSchema' in schema && isRecord(schema.jsonSchema));
    assert.ok(isRecord(schema.jsonSchema['properties']));
    assert.strictEqual(Object.keys(schema.jsonSchema['properties'])[0], 'surfaceId');
  });

  it('carries only names and purposes in index mode', () => {
    const sets = assembleSurfaceContracts({ Card: CARD_FIXTURE }, BUILTIN_SURFACE_CONTRACTS);
    const description = createRenderSurfaceTool({
      agentContracts: sets.agentContracts,
      builtinContracts: sets.builtinContracts,
      catalogId: 'fixture',
      mode: 'index',
    }).getDescription();
    assert.match(description, /- Card: Fixture card screen\./);
    assert.match(description, /InspectSurface/);
    assert.doesNotMatch(description, /chartType:/);
  });

  it('uses an agent-authored section stack when the agent ships one', () => {
    const agentStack = createSectionStackContract({ Card: CARD_FIXTURE });
    const tool = createRenderSurfaceTool({
      agentContracts: { SectionStack: agentStack, Card: CARD_FIXTURE },
      builtinContracts: {},
      catalogId: 'fixture',
      mode: 'full',
    });
    assert.match(tool.getDescription(), /### Card\n/);
    assert.doesNotMatch(tool.getDescription(), /### SectionStack/);
  });
});
