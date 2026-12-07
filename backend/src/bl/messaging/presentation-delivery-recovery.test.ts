import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import type { LanguageModelV3CallOptions, LanguageModelV3StreamResult } from '@ai-sdk/provider';
import {
  AgentFactory,
  DefaultPresenter,
  ToolLoopAgentRunner,
  defaultPolicies,
  SystemPromptProcessor,
  TurnInputProcessor,
  ToolModel,
  ToolRegistry,
  StateTree,
  InMemoryStateBackend,
  SessionManager,
  OpenAIClientToolSearchTool,
} from '../agent/agent-library.ts';
import {
  scriptedModel,
  ScriptedModel,
  type ScriptedStep,
} from '../../../vendor/agent-library/test-utils/scripted-model.ts';
import { SurfaceTool } from '../tools/impl/render-surface.tool.ts';
import {
  catalogPreservingRecoveryTools,
  createPresentationDeliveryPolicy,
  presentationRecoveryTools,
  PresentationDeliveryError,
} from './presentation-delivery-recovery.ts';
import type { ProviderType } from '../agent/model-provider.service.ts';
import {
  createPresentationStopCondition,
  presentationCompletionAllowed,
  presentationRecoveryAllowed,
  agentRunPresentationForChannel,
} from './agent-run-presentation.ts';
import type { TurnChannel } from '../../ws/resolve-turn-channel.ts';
import { isRecord } from '../../util/type-guards.ts';
import type { TurnProcessor } from '../../../vendor/agent-library/kernel/processors/types.ts';
import type { AgentKernelEventSink } from '../../../vendor/agent-library/kernel/events.ts';

const FAILURE = 'Die Antwort konnte nicht angezeigt werden. Bitte versuche es erneut.';

const RENDER_NAMES = ['RenderAnswer', 'RenderComparison'];

function executeContext() {
  const emitted: string[] = [];
  return {
    emitted,
    ctx: {
      toolCallId: 'repair',
      runner: { state: undefined },
      emitCustomEvent(name: string) {
        emitted.push(name);
      },
    },
  };
}

function recoveryTool(tools: readonly ToolModel[], name: string): ToolModel {
  const tool = tools.find((candidate) => candidate.getName() === name);
  assert.ok(tool, `${name} is in the recovery catalog`);
  return tool;
}

it('repair rejects input-state mutations before executing a renderer', async () => {
  const { registry } = tools();
  const tool = recoveryTool(catalogPreservingRecoveryTools(registry, RENDER_NAMES), 'RenderAnswer');
  const { ctx, emitted } = executeContext();
  await assert.rejects(
    tool.execute?.(
      { surfaceId: 'active', title: 'Answer', dataModel: { value: 'changed' } },
      ctx,
    ) ?? Promise.resolve(),
    /cannot change input state/,
  );
  assert.deepEqual(emitted, []);
});

it('recovery keeps every tool definition of the turn, in order', () => {
  const { registry } = tools();
  const recovery = catalogPreservingRecoveryTools(registry, RENDER_NAMES);
  assert.deepEqual(
    recovery.map((tool) => tool.getName()),
    registry.getAllTools().map((tool) => tool.getName()),
  );
  for (const [index, tool] of registry.getAllTools().entries()) {
    assert.deepStrictEqual(recovery[index].getDefinition(), tool.getDefinition());
    assert.equal(recovery[index].getDescription(), tool.getDescription());
    assert.equal(recovery[index].getParametersSchema(), tool.getParametersSchema());
  }
});

it('a non-render call during recovery returns the guard without running the tool', async () => {
  const { registry, booking } = tools();
  const tool = recoveryTool(
    catalogPreservingRecoveryTools(registry, RENDER_NAMES),
    'CreateBooking',
  );
  const result = await tool.execute?.({}, executeContext().ctx);
  assert.deepEqual(result, { output: 'Only the screen render is available now.' });
  assert.equal(booking.calls, 0);
});

it('a guarded tool shows no component while a render tool keeps its own', () => {
  const original = new CardTool();
  const recovery = catalogPreservingRecoveryTools(
    new ToolRegistry([...tools().registry.getAllTools(), original]),
    RENDER_NAMES,
  );
  const card = recoveryTool(recovery, 'ShowCard');
  assert.equal(original.getComponentName(), 'Card');
  assert.equal(card.getComponentName('call'), null);
  assert.deepStrictEqual(card.getDefinition(), original.getDefinition());
  assert.equal(recoveryTool(recovery, 'RenderAnswer').getComponentName('call'), 'Surface');
});

it('a second render during recovery is skipped as already rendered', async () => {
  const recovery = catalogPreservingRecoveryTools(tools().registry, RENDER_NAMES);
  const first = await recoveryTool(recovery, 'RenderAnswer').execute?.(
    { surfaceId: 'first', title: 'First', finishTurn: true },
    executeContext().ctx,
  );
  assert.ok(first && typeof first.output === 'string');
  assert.doesNotMatch(first.output, /already rendered/);
  const second = await recoveryTool(recovery, 'RenderComparison').execute?.(
    { surfaceId: 'second', title: 'Second', finishTurn: true },
    executeContext().ctx,
  );
  assert.deepEqual(second, {
    output: 'Skipped because the correction already rendered the answer.',
  });
});

class BookingTool extends ToolModel<Record<string, unknown>> {
  calls = 0;
  constructor() {
    super({
      name: 'CreateBooking',
      description: 'Create a booking.',
      toolType: 'function',
      parametersSchema: z.object({}),
    });
  }
  async execute() {
    this.calls++;
    return { output: 'Booking confirmed once.' };
  }
}

class CardTool extends ToolModel<Record<string, unknown>> {
  constructor() {
    super({
      name: 'ShowCard',
      description: 'Show a card.',
      toolType: 'function',
      parametersSchema: z.object({ title: z.string() }),
    });
  }
  override getComponentName(): string | null {
    return 'Card';
  }
  async execute() {
    return { output: 'Card shown.' };
  }
}

function tools() {
  const booking = new BookingTool();
  const registry = new ToolRegistry([
    ...['Answer', 'Comparison'].map(
      (component) =>
        new SurfaceTool({
          contract: {
            component,
            purpose: 'Present a grounded answer.',
            props: { title: { type: 'string', required: true, description: 'Answer title' } },
          },
          catalogId: 'test',
        }),
    ),
    booking,
  ]);
  return { registry, booking };
}

function render(surfaceId = 'active', finishTurn: boolean | undefined = true): ScriptedStep {
  return {
    toolCalls: [{ toolName: 'RenderAnswer', input: { surfaceId, title: 'Answer', finishTurn } }],
  };
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const item of stream) {
    result.push(item);
  }
  return result;
}

function setup(
  model: ScriptedModel,
  options: {
    registry?: ToolRegistry;
    timeoutMs?: number;
    sessionManager?: SessionManager;
    channel?: TurnChannel;
    voiceActive?: boolean;
    maxTurns?: number;
    maxModelCalls?: number;
    processors?: TurnProcessor[];
    onEvent?: AgentKernelEventSink;
    provider?: ProviderType;
  } = {},
) {
  const registry = options.registry ?? tools().registry;
  const channel = options.channel ?? 'omnibox';
  const presentation = agentRunPresentationForChannel(channel);
  const canCompleteWithRender = presentationCompletionAllowed(
    channel,
    presentation,
    options.voiceActive ?? false,
  );
  const delivery = presentationRecoveryAllowed(channel, presentation)
    ? createPresentationDeliveryPolicy({
        toolRegistry: registry,
        respectCompletionIntent: canCompleteWithRender,
        responseId: 'response',
        failureMessage: FAILURE,
        activeTargetPresent: true,
        timeoutMs: options.timeoutMs ?? 1_000,
        provider: options.provider ?? 'google-vertex',
      })
    : undefined;
  const factory = new AgentFactory({
    runner: new ToolLoopAgentRunner(),
    presenter: new DefaultPresenter(),
    policies: defaultPolicies,
  });
  const agent = factory.create({
    model,
    onEvent: options.onEvent,
    systemInstruction: 'You are the business. Use the committed German locale and grounded facts.',
    toolRegistry: registry,
    sessionManager: options.sessionManager,
    turnPolicy: delivery?.turn,
    processors: [
      new SystemPromptProcessor(
        () => 'You are the business. Use the committed German locale and grounded facts.',
      ),
      new TurnInputProcessor(),
      ...(options.processors ?? []),
    ],
    stopWhen: canCompleteWithRender ? createPresentationStopCondition(registry) : undefined,
    limits: {
      maxTurns: options.maxTurns ?? 5,
      maxModelCalls: options.maxModelCalls ?? 5,
      maxRetries: 0,
      maxContinuations: 0,
    },
  });
  agent.getState().onContent((event) => delivery?.observe(event.items));
  return agent;
}

async function run(steps: ScriptedStep[], options: Parameters<typeof setup>[1] = {}) {
  const model = scriptedModel(steps);
  const agent = setup(model, options);
  const handle = await agent.runHandle({ query: 'Tell me about this chart' });
  const [content, events, outcome] = await Promise.all([
    collect(handle.stream),
    collect(handle.agui),
    handle.done,
  ]);
  return { model, agent, content, events, outcome };
}

function terminalTypes(events: Awaited<ReturnType<typeof run>>['events']) {
  return events
    .filter((event) => event.type === 'RUN_FINISHED' || event.type === 'RUN_ERROR')
    .map((event) => event.type);
}

describe('same-turn presentation delivery', () => {
  it('keeps healthy final rendering to one call and one terminal event', async () => {
    const result = await run([render()]);
    assert.equal(result.outcome.status, 'ok');
    assert.equal(result.model.calls.length, 1);
    assert.deepEqual(terminalTypes(result.events), ['RUN_FINISHED']);
  });

  for (const channel of ['omnibox', 'screen'] as const) {
    for (const closing of [{}, { text: 'Completed answer.' }] satisfies ScriptedStep[]) {
      it(`accepts intermediate renders after a natural ${channel} stop with ${closing.text ? 'text' : 'no text'}`, async () => {
        const result = await run([render('active', false), render('active', false), closing], {
          channel,
        });
        assert.ok(result.outcome.status === 'ok');
        assert.equal(result.outcome.finishReason, 'stop');
        assert.equal(result.model.calls.length, 3);
        assert.deepEqual(terminalTypes(result.events), ['RUN_FINISHED']);
        const surfaces = result.content.filter(
          (item) =>
            item.type === 'Component' &&
            item.componentName === 'Surface' &&
            item.streaming?.state === 'output-available',
        );
        assert.equal(surfaces.length, 2);
        for (const surface of surfaces) {
          assert.ok(surface.type === 'Component');
          assert.equal(surface.streaming?.input?.finishTurn, false);
          assert.equal(surface.props.surfaceId, 'active');
          assert.ok(Array.isArray(surface.props.surfaceReplay));
        }
        assert.doesNotMatch(
          JSON.stringify(result.outcome.history),
          /Internal presentation feedback/,
        );
      });
    }
  }

  it('corrects missing delivery with the original context, tools and history', async () => {
    const observedTurns: string[] = [];
    const result = await run([{ text: 'The chart shows 42.' }, render()], {
      onEvent: (event) => {
        if (event.type === 'turn-start' || event.type === 'turn-end') {
          observedTurns.push(`${event.type}:${event.turnIndex}`);
        }
      },
    });
    assert.deepEqual(observedTurns, ['turn-start:0', 'turn-end:0', 'turn-start:1', 'turn-end:1']);
    assert.equal(result.outcome.status, 'ok');
    assert.equal(result.outcome.stopReason, 'blocking-tool');
    assert.equal(result.model.calls.length, 2);
    assert.deepEqual(result.model.calls[0].options.toolChoice, { type: 'auto' });
    assert.deepEqual(result.model.calls[1].options.toolChoice, { type: 'required' });
    assert.deepStrictEqual(
      result.model.calls[1].options.tools,
      result.model.calls[0].options.tools,
    );
    assert.doesNotMatch(JSON.stringify(result.model.calls[1].options.tools), /allOf/);
    const prompt = JSON.stringify(result.model.calls[1].prompt);
    assert.match(prompt, /You are the business/);
    assert.match(prompt, /committed German locale/);
    assert.match(prompt, /Tell me about this chart/);
    assert.match(prompt, /The chart shows 42/);
    const feedback = result.outcome.history.filter(
      (message) =>
        message.role === 'user' &&
        JSON.stringify(message).includes('Internal presentation feedback'),
    );
    assert.equal(feedback.length, 1, 'the correction feedback is stored once');
    assert.deepStrictEqual(feedback[0].providerOptions?.agentplace?.injected, true);
    assert.deepStrictEqual(feedback[0].providerOptions?.agentplace?.authored, 'system');
    assert.deepStrictEqual(feedback[0].providerOptions?.agentplace?.type, 'turn-continuation');
    assert.equal(result.outcome.history.filter((message) => message.role === 'user').length, 2);
    assert.equal(result.events.filter((event) => event.type === 'RUN_STARTED').length, 1);
    assert.deepEqual(terminalTypes(result.events), ['RUN_FINISHED']);
    assert.ok(
      result.content.some((item) => item.type === 'Component' && item.componentName === 'Surface'),
    );
  });

  it('does not repeat a completed business action during correction', async () => {
    const { registry, booking } = tools();
    const result = await run(
      [
        { toolCalls: [{ toolName: 'CreateBooking', input: {} }] },
        { text: 'Your booking is confirmed.' },
        {
          toolCalls: [
            { toolName: 'CreateBooking', input: {} },
            {
              toolName: 'RenderAnswer',
              input: { surfaceId: 'active', title: 'Booked', finishTurn: true },
            },
          ],
        },
      ],
      { registry },
    );
    assert.equal(result.outcome.status, 'ok');
    assert.equal(booking.calls, 1);
    assert.equal(result.model.calls.length, 3);
    assert.match(JSON.stringify(result.outcome.history), /Only the screen render is available now/);
  });

  const ROUTE_SELECTIONS: Array<{
    provider: ProviderType;
    toolChoice: unknown;
    allowedTools: unknown;
  }> = [
    { provider: 'amazon-bedrock-mantle', toolChoice: { type: 'auto' }, allowedTools: RENDER_NAMES },
    { provider: 'openai', toolChoice: { type: 'auto' }, allowedTools: RENDER_NAMES },
    { provider: 'anthropic', toolChoice: { type: 'auto' }, allowedTools: undefined },
    { provider: 'amazon-bedrock', toolChoice: { type: 'auto' }, allowedTools: undefined },
    { provider: 'google-vertex', toolChoice: { type: 'required' }, allowedTools: undefined },
  ];
  for (const expected of ROUTE_SELECTIONS) {
    it(`restricts the correction to the renderers on ${expected.provider}`, async () => {
      const result = await run([{ text: 'Answer.' }, render()], { provider: expected.provider });
      assert.equal(result.outcome.status, 'ok');
      const [turn, recovery] = result.model.calls.map((call) => call.options);
      assert.deepStrictEqual(recovery.tools, turn.tools);
      assert.deepEqual(recovery.toolChoice, expected.toolChoice);
      const openai = recovery.providerOptions?.openai;
      if (expected.allowedTools) {
        assert.deepEqual(openai?.allowedTools, {
          toolNames: expected.allowedTools,
          mode: 'required',
        });
      } else {
        assert.deepStrictEqual(recovery.providerOptions, turn.providerOptions);
      }
    });
  }

  for (const surfaceId of ['active', 'new-artifact']) {
    it('allows the model to choose surface identity: ' + surfaceId, async () => {
      const result = await run([{ text: 'Answer.' }, render(surfaceId)]);
      assert.equal(result.outcome.status, 'ok');
      assert.ok(
        result.content.some(
          (item) => item.type === 'Component' && item.props.surfaceId === surfaceId,
        ),
      );
    });
  }

  for (const voiceActive of [false, true]) {
    for (const finishTurn of [true, false, undefined]) {
      it(`respects render intent ${String(finishTurn)} with voice ${voiceActive}`, async () => {
        const first = render('active', finishTurn);
        if (finishTurn === undefined) {
          delete first.toolCalls?.[0].input.finishTurn;
        }
        const completesWithRender = finishTurn === true && !voiceActive;
        const steps = completesWithRender
          ? [first]
          : [first, { text: 'Completed answer.' }, render()];
        const result = await run(steps, { voiceActive });
        assert.equal(result.outcome.status, 'ok');
        const expected = completesWithRender ? 1 : 2;
        assert.equal(result.model.calls.length, expected);
      });
    }
  }

  for (const channel of ['omnibox', 'screen'] as const) {
    it(`repairs a text-only ${channel} answer once`, async () => {
      const result = await run([{ text: 'Complete answer.' }, render()], { channel });
      assert.equal(result.outcome.status, 'ok');
      assert.equal(result.model.calls.length, 2);
      assert.deepEqual(terminalTypes(result.events), ['RUN_FINISHED']);
    });
  }

  for (const channel of ['chat', 'voice', 'phone', 'http', 'mcp', 'trigger', 'cron'] as const) {
    it(`accepts a text-only ${channel} answer without screen repair`, async () => {
      const result = await run([{ text: 'Complete answer.' }], { channel });
      assert.equal(result.outcome.status, 'ok');
      assert.equal(result.model.calls.length, 1);
      assert.deepEqual(terminalTypes(result.events), ['RUN_FINISHED']);
    });
  }

  for (const laterAttempt of ['intermediate', 'failed', 'final'] as const) {
    it(`keeps final delivery accepted after later ${laterAttempt} rendering`, async () => {
      const input: Record<string, unknown> = {
        surfaceId: 'active',
        finishTurn: laterAttempt === 'final',
      };
      if (laterAttempt !== 'failed') {
        input.title = 'Later output';
      }
      const result = await run([
        {
          toolCalls: [
            {
              toolName: 'RenderAnswer',
              input: { surfaceId: 'active', title: 'Answer', finishTurn: true },
            },
            { toolName: 'RenderComparison', input },
          ],
        },
      ]);
      assert.equal(result.model.calls.length, 1);
      assert.equal(result.outcome.status, 'ok');
      assert.deepEqual(terminalTypes(result.events), ['RUN_FINISHED']);
    });
  }

  for (const step of [
    { text: 'Still only prose.' },
    { toolCalls: [{ toolName: 'RenderAnswer', input: { surfaceId: 'active' } }] },
    { toolCalls: [{ toolName: 'CreateBooking', input: {} }] },
    { text: 'Partial', finishReason: 'length' },
    { text: 'Filtered', finishReason: 'content-filter' },
    { streamError: new Error('provider failure') },
  ] satisfies ScriptedStep[]) {
    it('fails once without recursively recovering: ' + JSON.stringify(step), async () => {
      const { registry, booking } = tools();
      const result = await run([{ text: 'Completed answer.' }, step], { registry });
      assert.equal(result.model.calls.length, 2);
      assert.equal(booking.calls, 0);
      assert.equal(result.outcome.status, 'error');
      assert.ok(
        result.outcome.status === 'error' &&
          result.outcome.error instanceof PresentationDeliveryError,
      );
      assert.deepEqual(terminalTypes(result.events), ['RUN_ERROR']);
      const terminal = result.events.at(-1);
      assert.ok(terminal?.type === 'RUN_ERROR');
      assert.equal(terminal.message, FAILURE);
    });
  }

  it('does not repair empty completion or use an answer from an earlier step', async () => {
    const result = await run([{}]);
    assert.equal(result.model.calls.length, 1);
    assert.equal(result.outcome.status, 'error');
    assert.deepEqual(terminalTypes(result.events), ['RUN_ERROR']);
  });

  it('does not accept an intermediate render superseded by a failed render', async () => {
    const result = await run([
      render('active', false),
      { toolCalls: [{ toolName: 'RenderAnswer', input: { surfaceId: 'active' } }] },
      {},
    ]);
    assert.equal(result.outcome.status, 'error');
    assert.equal(result.model.calls.length, 3);
    assert.deepEqual(terminalTypes(result.events), ['RUN_ERROR']);
  });

  it('preserves a provider error after a successful intermediate render', async () => {
    const result = await run([
      render('active', false),
      { streamError: new Error('provider failure') },
    ]);
    assert.ok(result.outcome.status === 'error');
    assert.equal(result.model.calls.length, 2);
    assert.deepEqual(terminalTypes(result.events), ['RUN_ERROR']);
    assert.match(String(result.outcome.error), /provider failure/);
  });

  it('fails before making a call when no published renderer is available', async () => {
    const result = await run([{ text: 'Answer.' }], { registry: new ToolRegistry([]) });
    assert.equal(result.model.calls.length, 1);
    assert.equal(result.outcome.status, 'error');
  });

  it('does not exceed the enclosing turn budget to repair delivery', async () => {
    const result = await run([{ text: 'Answer.' }], { maxTurns: 1 });
    assert.equal(result.model.calls.length, 1);
    assert.equal(result.outcome.status, 'error');
    assert.deepEqual(terminalTypes(result.events), ['RUN_ERROR']);
  });

  it('repairs a natural text completion at the model-call limit', async () => {
    const result = await run([{ text: 'Answer.' }, render()], { maxModelCalls: 1 });
    assert.equal(result.model.calls.length, 2);
    assert.equal(result.outcome.status, 'ok');
    assert.equal(result.outcome.stopReason, 'blocking-tool');
    assert.deepEqual(terminalTypes(result.events), ['RUN_FINISHED']);
    assert.ok(
      result.content.some(
        (item) => item.type === 'Component' && item.streaming?.state === 'output-available',
      ),
    );
  });

  it('does not repair a tool step stopped by the model-call limit', async () => {
    const { registry, booking } = tools();
    const result = await run(
      [{ text: 'Starting a booking.', toolCalls: [{ toolName: 'CreateBooking', input: {} }] }],
      { registry, maxModelCalls: 1 },
    );
    assert.equal(result.model.calls.length, 1);
    assert.equal(result.outcome.status, 'ok');
    assert.equal(result.outcome.stopReason, 'max-steps');
    assert.equal(booking.calls, 1);
    assert.ok(
      !result.content.some((item) => item.type === 'Component' && item.componentName === 'Surface'),
    );
  });

  it('keeps the search tool and the deferred definitions in the correction continuation', async () => {
    const { registry } = tools();
    const research = new ToolModel({
      name: 'web_search',
      description: 'Search the web.',
      toolType: 'function',
      parametersSchema: z.object({ query: z.string() }),
    });
    research.discovery = { group: { name: 'research', description: 'Search the web.' } };
    registry.registerTool(research);
    registry.registerTool(new OpenAIClientToolSearchTool(registry));
    const model = scriptedModel([{ text: 'The chart shows 42.' }, render()], {
      provider: 'bedrock-mantle.responses',
    });
    const agent = setup(model, { registry, provider: 'amazon-bedrock-mantle' });
    const handle = await agent.runHandle({ query: 'Tell me about this chart' });
    const [, , outcome] = await Promise.all([
      collect(handle.stream),
      collect(handle.agui),
      handle.done,
    ]);

    assert.equal(outcome.status, 'ok');
    assert.equal(model.calls.length, 2);
    const [answer, correction] = model.calls.map((call) => call.options.tools ?? []);
    assert.deepStrictEqual(correction, answer);
    assert.deepStrictEqual(
      correction.map((tool) => [
        tool.name,
        tool.type === 'function' ? tool.providerOptions?.openai?.deferLoading : tool.id,
      ]),
      [
        ['RenderAnswer', undefined],
        ['RenderComparison', undefined],
        ['CreateBooking', undefined],
        ['web_search', true],
        ['tool_search', 'openai.tool_search'],
      ],
    );
  });

  it('allows only one actual rendering from parallel corrective calls', async () => {
    const result = await run([
      { text: 'Answer.' },
      {
        toolCalls: [
          {
            toolName: 'RenderAnswer',
            input: { surfaceId: 'first', title: 'First', finishTurn: true },
          },
          {
            toolName: 'RenderComparison',
            input: { surfaceId: 'second', title: 'Second', finishTurn: true },
          },
        ],
      },
    ]);
    assert.equal(result.outcome.status, 'ok');
    const published = result.content.filter(
      (item) =>
        item.type === 'Component' &&
        item.streaming?.state === 'output-available' &&
        Array.isArray(item.props.surfaceReplay),
    );
    assert.equal(published.length, 1);
    assert.ok(published[0].type === 'Component' && published[0].props.surfaceId === 'first');
  });

  it('persists repair through the original recorder and resumes with the actual tool pair', async () => {
    const tree = new StateTree(new InMemoryStateBackend());
    const manager = new SessionManager(tree);
    const firstModel = scriptedModel([{ text: 'The chart shows 42.' }, render()]);
    const first = setup(firstModel, { sessionManager: manager });
    const handle = await first.runHandle({
      query: 'Tell me about this chart',
      sessionId: 'session',
    });
    await collect(handle.stream);
    assert.equal((await handle.done).status, 'ok');
    const content = await manager.loadContent('session');
    assert.ok(
      content.some((item) => item.type === 'Component' && item.componentName === 'Surface'),
    );
    const nextModel = scriptedModel([render()]);
    const next = setup(nextModel, { sessionManager: new SessionManager(tree) });
    const nextHandle = await next.runHandle({ query: 'And why?', sessionId: 'session' });
    await collect(nextHandle.stream);
    assert.equal((await nextHandle.done).status, 'ok');
    const prompt = JSON.stringify(nextModel.calls[0].prompt);
    assert.match(prompt, /The chart shows 42/);
    assert.match(prompt, /tool-call/);
    assert.match(prompt, /tool-result/);
    assert.match(prompt, /And why/);
    assert.match(prompt, /Internal presentation feedback/);
    const messages = await manager.loadConversation('session');
    assert.equal(
      messages.filter((message) => isRecord(message.data) && message.data['role'] === 'user')
        .length,
      3,
    );
    const storedContent = await manager.loadContent('session');
    assert.doesNotMatch(JSON.stringify(storedContent), /Internal presentation feedback/);
  });

  for (const finishReason of ['length', 'content-filter'] as const) {
    it('does not reinterpret ordinary ' + finishReason + ' output', async () => {
      const result = await run([{ text: 'Not a completed answer', finishReason }]);
      assert.equal(result.model.calls.length, 1);
    });
  }
});

class WaitingModel extends ScriptedModel {
  readonly entered = Promise.withResolvers<void>();

  override async doStream(
    options: LanguageModelV3CallOptions,
  ): Promise<LanguageModelV3StreamResult> {
    if (this.calls.length === 0) {
      return super.doStream(options);
    }
    this.entered.resolve();
    const signal = options.abortSignal;
    assert.ok(signal);
    signal.throwIfAborted();
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    throw new Error('unreachable');
  }
}

describe('corrective continuation cancellation', () => {
  it('does not start another model call when the repair expires during prompt setup', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let passes = 0;
    const model = scriptedModel([{ text: 'Answer.' }, render()]);
    const agent = setup(model, {
      timeoutMs: 20,
      processors: [
        {
          async process() {
            if (++passes === 2) {
              entered.resolve();
              await release.promise;
            }
            return null;
          },
        },
      ],
    });
    const handle = await agent.runHandle({ query: 'Question' });
    await entered.promise;
    assert.equal((await handle.done).status, 'error');
    release.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(model.calls.length, 1);
  });

  for (const cancel of [false, true]) {
    it(cancel ? 'cancels the same turn' : 'bounds a stalled correction', {
      timeout: 2_000,
    }, async () => {
      const model = new WaitingModel([{ text: 'Answer.' }]);
      const agent = setup(model, { timeoutMs: cancel ? 1_000 : 20 });
      const handle = await agent.runHandle({ query: 'Question' });
      const content = collect(handle.stream);
      const events = collect(handle.agui);
      await model.entered.promise;
      if (cancel) {
        handle.stream.abort();
      }
      await content;
      const outcome = await handle.done;
      assert.equal(outcome.status, cancel ? 'aborted' : 'error');
      const terminal = (await events).at(-1);
      if (cancel) {
        assert.ok(terminal?.type === 'RUN_FINISHED');
        assert.equal(terminal.x?.status, 'aborted');
      } else {
        assert.ok(terminal?.type === 'RUN_ERROR');
        assert.equal(terminal.message, FAILURE);
      }
    });
  }
});

it('selects all published Surface tools, not business tools', () => {
  assert.deepEqual(
    presentationRecoveryTools(tools().registry).map((tool) => tool.getName()),
    ['RenderAnswer', 'RenderComparison'],
  );
});
