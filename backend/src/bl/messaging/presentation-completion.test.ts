import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from '@ai-sdk/provider';
import {
  Agent,
  ToolRegistry,
  ToolModel,
  SessionManager,
  StateTree,
  InMemoryStateBackend,
  type AgentContent,
} from '../agent/agent-library.ts';
import {
  scriptedModel,
  ScriptedModel,
  type ScriptedStep,
} from '../../../vendor/agent-library/test-utils/scripted-model.ts';
import { SurfaceTool } from '../tools/impl/render-surface.tool.ts';
import {
  createPresentationStopCondition,
  presentationCompletionAllowed,
  DEFAULT_AGENT_RUN_PRESENTATION,
  SCREENLESS_AGENT_RUN_PRESENTATION,
} from './agent-run-presentation.ts';
import { isRecord } from '../../util/type-guards.ts';
import { createPresentationDeliveryPolicy } from './presentation-delivery-recovery.ts';

class LookupTool extends ToolModel<Record<string, unknown>> {
  calls = 0;
  constructor() {
    super({
      name: 'Lookup',
      description: 'Fetch data',
      toolType: 'function',
      parametersSchema: z.object({
        fail: z.boolean().optional(),
        finishTurn: z.boolean().optional(),
      }),
    });
  }
  async execute(input: Record<string, unknown>) {
    this.calls++;
    if (input.fail === true) {
      throw new Error('Lookup failed');
    }
    return { output: 'Verified fact' };
  }
}

function registry() {
  return new ToolRegistry([
    new SurfaceTool({
      contract: {
        component: 'Answer',
        purpose: 'Present an answer.',
        props: { title: { type: 'string', required: true, description: 'Answer' } },
      },
      catalogId: 'fixture',
    }),
    new LookupTool(),
  ]);
}

async function collect(stream: AsyncIterable<AgentContent>) {
  const content: AgentContent[] = [];
  for await (const part of stream) {
    content.push(part);
  }
  return content;
}

class ProviderToolsModel extends ScriptedModel {
  beforeRender: LanguageModelV3StreamPart[] = [];
  afterRender: LanguageModelV3StreamPart[] = [];

  override async doStream(options: LanguageModelV3CallOptions) {
    const result = await super.doStream(options);
    if (this.calls.length !== 1) {
      return result;
    }
    const { beforeRender, afterRender } = this;
    return {
      ...result,
      stream: result.stream.pipeThrough(
        new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
          transform(part, controller) {
            if (part.type === 'tool-input-start' && part.toolName === 'RenderAnswer') {
              for (const event of beforeRender) {
                controller.enqueue(event);
              }
            }
            if (part.type === 'finish') {
              for (const event of afterRender) {
                controller.enqueue(event);
              }
            }
            controller.enqueue(part);
          },
        }),
      ),
    };
  }
}

const searchCall: LanguageModelV3StreamPart = {
  type: 'tool-call',
  toolCallId: 'search-1',
  toolName: 'web_search',
  input: '{}',
  providerExecuted: true,
  dynamic: true,
};
const searchResult: LanguageModelV3StreamPart = {
  type: 'tool-result',
  toolCallId: 'search-1',
  toolName: 'web_search',
  result: { text: 'Verified search result' },
  dynamic: true,
};

describe('final Render completion', () => {
  it('is eligible only for a live permitted screen with no voice listener', () => {
    for (const channel of ['omnibox', 'screen'] as const) {
      assert.equal(
        presentationCompletionAllowed(channel, DEFAULT_AGENT_RUN_PRESENTATION, false),
        true,
      );
      assert.equal(
        presentationCompletionAllowed(channel, DEFAULT_AGENT_RUN_PRESENTATION, true),
        false,
      );
      assert.equal(
        presentationCompletionAllowed(channel, SCREENLESS_AGENT_RUN_PRESENTATION, false),
        false,
      );
      assert.equal(
        presentationCompletionAllowed(
          channel,
          { screenContext: 'live', uiEffects: 'forbidden' },
          false,
        ),
        false,
      );
    }
    for (const channel of [
      'chat',
      'voice',
      'phone',
      'http',
      'mcp',
      'trigger',
      'cron',
      undefined,
    ] as const) {
      assert.equal(
        presentationCompletionAllowed(channel, DEFAULT_AGENT_RUN_PRESENTATION, false),
        false,
      );
    }
  });

  const cases: {
    name: string;
    step: ScriptedStep;
    calls: number;
    enabled?: boolean;
    beforeRender?: LanguageModelV3StreamPart[];
    afterRender?: LanguageModelV3StreamPart[];
  }[] = [
    {
      name: 'final text completes without another model call',
      step: { text: 'The answer.' },
      calls: 1,
    },
    {
      name: 'text accompanying ordinary tool work is not final',
      step: { text: 'Looking it up.', toolCalls: [{ toolName: 'Lookup', input: {} }] },
      calls: 2,
    },
    {
      name: 'an unrelated tool argument does not declare presentation completion',
      step: { toolCalls: [{ toolName: 'Lookup', input: { finishTurn: true } }] },
      calls: 2,
    },
    {
      name: 'final successful render',
      step: {
        toolCalls: [
          {
            toolName: 'RenderAnswer',
            input: { surfaceId: 'screen', title: 'Answer', finishTurn: true },
          },
        ],
      },
      calls: 1,
    },
    ...[
      {
        name: 'final render after three completed provider searches',
        beforeRender: [1, 2, 3].flatMap((index) => [
          { ...searchCall, toolCallId: `search-${index}` },
          { ...searchResult, toolCallId: `search-${index}` },
        ]),
        calls: 1,
      },
      {
        name: 'final render completes after a failed provider search',
        beforeRender: [searchCall, { ...searchResult, isError: true }],
        calls: 1,
      },
      {
        name: 'final render does not depend on provider result ordering',
        beforeRender: [searchCall],
        afterRender: [searchResult],
        calls: 1,
      },
    ].map((example) => ({
      ...example,
      step: {
        toolCalls: [
          {
            toolName: 'RenderAnswer',
            input: { surfaceId: 'screen', title: 'Answer', finishTurn: true },
          },
        ],
      },
    })),
    ...[undefined, false].map((finishTurn) => ({
      name: `ordinary continuation for ${String(finishTurn)}`,
      step: {
        toolCalls: [
          { toolName: 'RenderAnswer', input: { surfaceId: 'screen', title: 'Answer', finishTurn } },
        ],
      },
      calls: 2,
    })),
    {
      name: 'invalid render is not success',
      step: {
        toolCalls: [{ toolName: 'RenderAnswer', input: { surfaceId: 'screen', finishTurn: true } }],
      },
      calls: 2,
    },
    {
      name: 'malformed intent is not success',
      step: {
        toolCalls: [
          {
            toolName: 'RenderAnswer',
            input: { surfaceId: 'screen', title: 'Answer', finishTurn: 'true' },
          },
        ],
      },
      calls: 2,
    },
    {
      name: 'final render completes a mixed batch after provider search',
      beforeRender: [searchCall, searchResult],
      step: {
        toolCalls: [
          {
            toolName: 'RenderAnswer',
            input: { surfaceId: 'screen', title: 'Answer', finishTurn: true },
          },
          { toolName: 'Lookup', input: {} },
        ],
      },
      calls: 1,
    },
    {
      name: 'a final render completes a batch with another failed tool',
      step: {
        toolCalls: [
          { toolName: 'Lookup', input: { fail: true } },
          {
            toolName: 'RenderAnswer',
            input: { surfaceId: 'screen', title: 'Lookup unavailable', finishTurn: true },
          },
        ],
      },
      calls: 1,
    },
    {
      name: 'a failed final render still needs another model call',
      step: {
        toolCalls: [
          { toolName: 'Lookup', input: {} },
          { toolName: 'RenderAnswer', input: { surfaceId: 'screen', finishTurn: true } },
        ],
      },
      calls: 2,
    },
    {
      name: 'final intent completes a batch with multiple renders',
      step: {
        toolCalls: [
          {
            toolName: 'RenderAnswer',
            input: { surfaceId: 'screen', title: 'First', finishTurn: false },
          },
          {
            toolName: 'RenderAnswer',
            input: { surfaceId: 'screen', title: 'Second', finishTurn: true },
          },
        ],
      },
      calls: 1,
    },
    {
      name: 'voice retains a closing model step',
      enabled: false,
      step: {
        toolCalls: [
          {
            toolName: 'RenderAnswer',
            input: { surfaceId: 'screen', title: 'Answer', finishTurn: true },
          },
        ],
      },
      calls: 2,
    },
    {
      name: 'does not early-complete a length step',
      step: {
        finishReason: 'length',
        toolCalls: [
          {
            toolName: 'RenderAnswer',
            input: { surfaceId: 'screen', title: 'Answer', finishTurn: true },
          },
        ],
      },
      calls: 2,
    },
  ];
  for (const example of cases) {
    it(example.name, async () => {
      const tools = registry();
      const model = new ProviderToolsModel([example.step, { text: 'Next reasoning or voice.' }]);
      model.beforeRender = example.beforeRender ?? [];
      model.afterRender = example.afterRender ?? [];
      const agent = new Agent({
        model,
        toolRegistry: tools,
        limits: { maxModelCalls: 3 },
        stopWhen: example.enabled === false ? undefined : createPresentationStopCondition(tools),
      });
      const run = await agent.runHandle({ query: 'Answer me' });
      await collect(run.stream);
      assert.equal((await run.done).status, 'ok');
      assert.equal(model.calls.length, example.calls);
      if (example.step.toolCalls?.some((call) => call.toolName === 'Lookup')) {
        const lookup = tools.getToolByName('Lookup');
        assert.ok(lookup instanceof LookupTool);
        assert.equal(lookup.calls, 1);
      }
    });
  }

  it('preserves content-filter termination without executing the final render', async (t) => {
    const tools = registry();
    const render = tools.getToolByName('RenderAnswer');
    assert.ok(render instanceof SurfaceTool);
    const execute = t.mock.method(render, 'execute');
    const model = scriptedModel([
      {
        finishReason: 'content-filter',
        toolCalls: [
          {
            toolName: 'RenderAnswer',
            input: { surfaceId: 'screen', title: 'Answer', finishTurn: true },
          },
        ],
      },
      { text: 'Must not continue.' },
    ]);
    const agent = new Agent({
      model,
      toolRegistry: tools,
      limits: { maxModelCalls: 3 },
      stopWhen: createPresentationStopCondition(tools),
    });
    const run = await agent.runHandle({ query: 'Answer me' });
    await collect(run.stream);
    const outcome = await run.done;
    assert.ok(outcome.status === 'ok');
    assert.equal(outcome.finishReason, 'content-filter');
    assert.equal(outcome.stopReason, undefined);
    assert.equal(model.calls.length, 1);
    assert.equal(execute.mock.callCount(), 0);
  });

  it('records each tool result once before the next user message', async () => {
    const tree = new StateTree(new InMemoryStateBackend());
    const manager = new SessionManager(tree);
    await manager.getOrCreate('session', 'web');
    const tools = registry();
    const firstModel = new ProviderToolsModel([
      {
        reasoning: 'Choose the visible answer.',
        toolCalls: [
          {
            toolName: 'RenderAnswer',
            toolCallId: 'final-call',
            input: { surfaceId: 'screen', title: 'First answer', finishTurn: true },
          },
          { toolName: 'Lookup', toolCallId: 'lookup-call', input: {} },
        ],
      },
    ]);
    firstModel.beforeRender = [searchCall, searchResult];
    const delivery = createPresentationDeliveryPolicy({
      toolRegistry: tools,
      respectCompletionIntent: true,
      responseId: 'first-response',
      failureMessage: 'Answer was not displayed',
      activeTargetPresent: false,
      provider: 'google-vertex',
    });
    const first = new Agent({
      policies: { turn: delivery.turn },
      model: firstModel,
      toolRegistry: tools,
      sessionManager: manager,
      stopWhen: createPresentationStopCondition(tools),
      limits: { maxModelCalls: 1 },
    });
    first.getState().onContent((event) => delivery.observe(event.items));
    const firstRun = await first.runHandle({ query: 'First question', sessionId: 'session' });
    await collect(firstRun.stream);
    const outcome = await firstRun.done;
    assert.equal(outcome.status, 'ok');
    assert.equal(outcome.stopReason, 'stop-condition');
    assert.equal(firstModel.calls.length, 1);
    const content = await manager.loadContent('session');
    const surface = content.find(
      (part) => part.type === 'Component' && part.componentName === 'Surface',
    );
    assert.ok(surface?.type === 'Component' && isRecord(surface.props));
    assert.ok(Array.isArray(surface.props.surfaceReplay));

    const nextModel = scriptedModel([
      {
        toolCalls: [
          {
            toolName: 'RenderAnswer',
            input: { surfaceId: 'screen', title: 'Follow-up', finishTurn: true },
          },
        ],
      },
    ]);
    const next = new Agent({
      model: nextModel,
      toolRegistry: tools,
      sessionManager: new SessionManager(tree),
      stopWhen: createPresentationStopCondition(tools),
    });
    const nextRun = await next.runHandle({ query: 'Explain that answer', sessionId: 'session' });
    await collect(nextRun.stream);
    assert.equal((await nextRun.done).status, 'ok');
    const prompt = nextModel.calls[0].prompt.filter((message) => message.role !== 'system');
    assert.deepEqual(
      prompt.map((message) => message.role),
      ['user', 'assistant', 'tool', 'user'],
    );
    const assistant = prompt[1];
    assert.equal(assistant.role, 'assistant');
    assert.ok(assistant.role === 'assistant');
    assert.ok(
      assistant.content.some(
        (part) =>
          part.type === 'tool-call' && part.toolCallId === 'search-1' && part.providerExecuted,
      ),
    );
    const searchResults = assistant.content.filter(
      (part) => part.type === 'tool-result' && part.toolCallId === 'search-1',
    );
    assert.equal(searchResults.length, 1);
    const search = searchResults[0];
    assert.ok(search?.type === 'tool-result');
    assert.deepEqual(search.output, {
      type: 'json',
      value: { text: 'Verified search result' },
    });
    const call = assistant.content.find(
      (part) => part.type === 'tool-call' && part.toolCallId === 'final-call',
    );
    assert.ok(call && call.type === 'tool-call');
    assert.equal(call.toolCallId, 'final-call');
    assert.deepEqual(call.input, { surfaceId: 'screen', title: 'First answer', finishTurn: true });
    const toolResult = prompt[2];
    assert.ok(toolResult.role === 'tool');
    const results = toolResult.content.filter((part) => part.type === 'tool-result');
    assert.deepEqual(results.map((part) => part.toolCallId).sort(), ['final-call', 'lookup-call']);
    const lookupResult = results.find((part) => part.toolCallId === 'lookup-call');
    assert.ok(lookupResult?.type === 'tool-result');
    assert.deepEqual(lookupResult.output, { type: 'text', value: 'Verified fact' });
    assert.ok(assistant.content.some((part) => part.type === 'reasoning'));
  });
});
