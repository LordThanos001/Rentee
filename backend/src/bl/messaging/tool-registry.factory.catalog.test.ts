import assert from 'node:assert';
import { describe, it } from 'node:test';
import { asSchema } from '@ai-sdk/provider-utils';
import { z } from 'zod';
import type { ModelProvider } from '../agent/interfaces.ts';
import {
  InMemoryStateBackend,
  StateTree,
  type ToolExecuteContext,
  type ToolModel,
} from '../agent/agent-library.ts';
import { isRecord } from '../../util/type-guards.ts';
import { MCPServerRegistry } from '../tools/mcp-server.registry.ts';
import { AgentStorageFactoryService } from '../../services/agent-storage-factory.service.ts';
import {
  DEFAULT_AGENT_RUN_PRESENTATION,
  SCREENLESS_AGENT_RUN_PRESENTATION,
  agentRunPresentationForChannel,
  type AgentRunPresentationCapability,
} from './agent-run-presentation.ts';
import {
  ToolRegistryFactory,
  sessionCanCarryVoice,
  sessionCanHearProgress,
} from './tool-registry.factory.ts';
import type { RenderCatalogMode } from '../builtin-catalog/catalog-text.ts';
import { applyToolDiscovery } from './tool-discovery-policy.ts';
import type { TurnChannel } from '../../ws/resolve-turn-channel.ts';

const unusedModelProvider: ModelProvider = {
  getModel: async () => {
    throw new Error('model lookup is not used while assembling these tools');
  },
};

const WEB_CHAT = DEFAULT_AGENT_RUN_PRESENTATION;
const LIVE_VOICE: AgentRunPresentationCapability = {
  ...DEFAULT_AGENT_RUN_PRESENTATION,
  voiceOutput: 'streamed',
};
const PHONE = SCREENLESS_AGENT_RUN_PRESENTATION;
const CHANNEL = agentRunPresentationForChannel(undefined);
const GPT_LIVE = 'gpt-live-1';
const REALTIME = 'gpt-realtime-2.1';

function dependencies() {
  return {
    storage: new AgentStorageFactoryService({
      apiBaseUrl: 'https://api.example.test',
      modelAccessToken: 'eyJhbGciOiJub25lIn0.eyJhZ2VudElkIjoiYWdlbnQtMSJ9.',
    }),
    mcp: new MCPServerRegistry({ loadEnabledServers: () => ({}) }),
  };
}

async function chatTools(
  sessionType: string,
  runPresentation: AgentRunPresentationCapability,
  voiceActive: boolean,
  channel: TurnChannel = 'omnibox',
  browserVoiceModel = GPT_LIVE,
): Promise<ToolModel[]> {
  const { storage, mcp } = dependencies();
  const registry = await ToolRegistryFactory.createToolRegistry(
    'test-model',
    unusedModelProvider,
    storage,
    mcp,
    undefined,
    sessionType,
    undefined,
    'session-1',
    undefined,
    {
      voiceCapable: sessionCanCarryVoice(sessionType),
      progressAudible: sessionCanHearProgress({ sessionType, channel, browserVoiceModel }),
      voiceActive,
      runPresentation,
    },
  );
  return registry.getAllTools();
}

async function webChatToolsWithSessionState(
  renderCatalog?: RenderCatalogMode,
): Promise<ToolModel[]> {
  const { storage, mcp } = dependencies();
  const registry = await ToolRegistryFactory.createToolRegistry(
    'test-model',
    unusedModelProvider,
    storage,
    mcp,
    new StateTree(new InMemoryStateBackend()),
    'web',
    undefined,
    'session-1',
    undefined,
    { voiceCapable: true, voiceActive: false, runPresentation: WEB_CHAT, renderCatalog },
  );
  return registry.getAllTools();
}

async function channelTools(voiceActive: boolean): Promise<ToolModel[]> {
  const { storage, mcp } = dependencies();
  return ToolRegistryFactory.createPlatformTools(
    'test-model',
    unusedModelProvider,
    storage,
    mcp,
    undefined,
    'session-1',
    undefined,
    undefined,
    { voiceActive, runPresentation: CHANNEL },
  );
}

async function discoveredBrowserCatalog(
  protocol: 'openai-responses' | 'anthropic-messages',
  runPresentation: AgentRunPresentationCapability,
  voiceActive: boolean,
  channel: TurnChannel,
): Promise<string[]> {
  const { storage, mcp } = dependencies();
  const registry = await ToolRegistryFactory.createToolRegistry(
    'openai.gpt-6-astra',
    unusedModelProvider,
    storage,
    mcp,
    new StateTree(new InMemoryStateBackend()),
    undefined,
    undefined,
    'session-1',
    undefined,
    {
      voiceCapable: sessionCanCarryVoice(undefined),
      progressAudible: sessionCanHearProgress({
        sessionType: undefined,
        channel,
        browserVoiceModel: GPT_LIVE,
      }),
      voiceActive,
      runPresentation,
    },
  );
  const presented = applyToolDiscovery(
    registry,
    protocol === 'anthropic-messages' ? 'anthropic-client-search' : 'openai-client-search',
  );
  return presented.getAllTools().map((tool) => {
    const sdkTool = tool.getAiSdkTool();
    return JSON.stringify([
      tool.getDefinition(),
      sdkTool?.type === 'provider' ? sdkTool.args : (sdkTool?.description ?? null),
    ]);
  });
}

function ctx(): ToolExecuteContext {
  return { runner: { state: undefined }, toolCallId: 'call-1' };
}

function catalogOf(tools: readonly ToolModel[]): string[][] {
  return tools.map((tool) => [
    tool.getName(),
    tool.getDescription(),
    JSON.stringify(tool.getParameters()),
  ]);
}

async function providerInputSchema(tool: ToolModel): Promise<unknown> {
  const parameters = tool.getParametersSchema();
  if (parameters instanceof z.ZodType) {
    return asSchema(parameters).jsonSchema;
  }
  if ('jsonSchema' in parameters) {
    return parameters.jsonSchema;
  }
  throw new Error(`${tool.getName()} has an unrecognized parameters schema`);
}

function names(tools: readonly ToolModel[]): string[] {
  return tools.map((tool) => tool.getName());
}

function toolNamed(tools: readonly ToolModel[], name: string): ToolModel {
  const tool = tools.find((candidate) => candidate.getName() === name);
  assert.ok(tool, `${name} is registered`);
  return tool;
}

describe('ToolRegistryFactory catalog stability', () => {
  const sessions: ReadonlyArray<
    [
      label: string,
      browserVoiceModel: string,
      turns: ReadonlyArray<[AgentRunPresentationCapability, TurnChannel, boolean]>,
      reportsProgress: boolean,
    ]
  > = [
    [
      'GPT-Live browser',
      GPT_LIVE,
      [
        [WEB_CHAT, 'omnibox', false],
        [LIVE_VOICE, 'voice', true],
        [WEB_CHAT, 'omnibox', true],
        [WEB_CHAT, 'omnibox', false],
      ],
      false,
    ],
    [
      'realtime-voice browser',
      REALTIME,
      [
        [WEB_CHAT, 'omnibox', false],
        [WEB_CHAT, 'voice', true],
        [WEB_CHAT, 'omnibox', true],
        [WEB_CHAT, 'omnibox', false],
      ],
      true,
    ],
    [
      'phone',
      GPT_LIVE,
      [
        [PHONE, 'phone', true],
        [PHONE, 'phone', false],
      ],
      true,
    ],
  ];
  for (const [label, browserVoiceModel, turns, reportsProgress] of sessions) {
    it(`keeps one catalog for a ${label} session whatever the turn's modality`, async () => {
      const catalogs: string[][][] = [];
      for (const [presentation, channel, voiceActive] of turns) {
        catalogs.push(
          catalogOf(await chatTools('web', presentation, voiceActive, channel, browserVoiceModel)),
        );
      }
      for (const catalog of catalogs.slice(1)) {
        assert.deepStrictEqual(catalog, catalogs[0]);
      }
      assert.strictEqual(
        catalogs[0].some(([name]) => name === 'report_progress'),
        reportsProgress,
      );
    });
  }

  for (const protocol of ['openai-responses', 'anthropic-messages'] as const) {
    it(`keeps one catalog with discovery on across typed, voice and typed turns on ${protocol}`, async () => {
      const typed = await discoveredBrowserCatalog(protocol, WEB_CHAT, false, 'omnibox');
      const spoken = await discoveredBrowserCatalog(protocol, LIVE_VOICE, true, 'voice');
      const typedAgain = await discoveredBrowserCatalog(protocol, WEB_CHAT, false, 'omnibox');

      assert.deepStrictEqual(spoken, typed);
      assert.deepStrictEqual(typedAgain, typed);
      assert.ok(typed.some((entry) => entry.includes('"discovery"')));
      assert.ok(typed.some((entry) => entry.includes('"tool_search"')));
    });
  }

  it('registers progress reports for a browser session only when its voice is not GPT-Live', async () => {
    const live = names(await chatTools('web', WEB_CHAT, false, 'omnibox', GPT_LIVE));
    const realtime = names(await chatTools('web', WEB_CHAT, false, 'omnibox', REALTIME));
    assert.deepStrictEqual(
      [live.includes('report_progress'), live.includes('playVoiceAssistance')],
      [false, true],
    );
    assert.deepStrictEqual(
      [realtime.includes('report_progress'), realtime.includes('playVoiceAssistance')],
      [true, true],
    );
  });

  it("orders the catalog in the platform's canonical catalog order", async () => {
    for (const tools of [await chatTools('web', WEB_CHAT, true), await channelTools(false)]) {
      const order = names(tools);
      assert.deepStrictEqual(
        order,
        [...order].sort((a, b) => a.localeCompare(b, 'en')),
      );
    }
  });

  it('never gives channel, trigger or schedule runs the voice tools', async () => {
    for (const voiceActive of [false, true]) {
      assert.ok(!names(await channelTools(voiceActive)).includes('report_progress'));
      assert.ok(!names(await channelTools(voiceActive)).includes('playVoiceAssistance'));
      for (const [sessionType, channel] of [
        ['trigger', 'trigger'],
        ['schedule', 'cron'],
      ] as const) {
        const tools = names(await chatTools(sessionType, CHANNEL, voiceActive, channel, REALTIME));
        assert.ok(!tools.includes('report_progress'), `${sessionType} has no report_progress`);
        assert.ok(!tools.includes('playVoiceAssistance'), `${sessionType} has no UI speech`);
      }
    }
  });

  it('never gives HTTP or MCP api sessions the voice tools, on a typed or a click turn', async () => {
    for (const voiceActive of [false, true]) {
      for (const presentation of [CHANNEL, WEB_CHAT]) {
        const tools = names(await chatTools('api', presentation, voiceActive, 'http', REALTIME));
        assert.ok(!tools.includes('report_progress'), 'api has no report_progress');
        assert.ok(!tools.includes('playVoiceAssistance'), 'api has no UI speech');
      }
    }
  });

  it('treats browser, live voice and phone sessions as able to carry voice, and no others', () => {
    assert.deepStrictEqual(
      ['web', 'phone', undefined, 'api', 'trigger', 'schedule'].map(sessionCanCarryVoice),
      [true, true, true, false, false, false],
    );
  });

  it('lets a progress report be heard on a phone call or on browser voice that is not GPT-Live', () => {
    const cases: Array<[string, Parameters<typeof sessionCanHearProgress>[0], boolean]> = [
      [
        'typed turn, GPT-Live browser voice',
        { sessionType: undefined, channel: 'omnibox', browserVoiceModel: GPT_LIVE },
        false,
      ],
      [
        'voice turn, GPT-Live browser voice',
        { sessionType: undefined, channel: 'voice', browserVoiceModel: GPT_LIVE },
        false,
      ],
      [
        'typed turn, realtime browser voice',
        { sessionType: undefined, channel: 'omnibox', browserVoiceModel: REALTIME },
        true,
      ],
      [
        'voice turn, realtime browser voice',
        { sessionType: undefined, channel: 'voice', browserVoiceModel: REALTIME },
        true,
      ],
      [
        'phone turn, GPT-Live browser voice',
        { sessionType: undefined, channel: 'phone', browserVoiceModel: GPT_LIVE },
        true,
      ],
      [
        'unlabelled turn, GPT-Live browser voice',
        { sessionType: undefined, channel: undefined, browserVoiceModel: GPT_LIVE },
        false,
      ],
      ['HTTP api', { sessionType: 'api', channel: 'http', browserVoiceModel: REALTIME }, false],
      [
        'trigger',
        { sessionType: 'trigger', channel: 'trigger', browserVoiceModel: REALTIME },
        false,
      ],
      [
        'schedule',
        { sessionType: 'schedule', channel: 'cron', browserVoiceModel: REALTIME },
        false,
      ],
    ];

    assert.deepStrictEqual(
      cases.map(([label, session]) => [label, sessionCanHearProgress(session)]),
      cases.map(([label, , heard]) => [label, heard]),
    );
  });
});

describe('ToolRegistryFactory per-turn voice conditions', () => {
  it('declines progress reports on a typed turn', async () => {
    const tool = toolNamed(
      await chatTools('web', WEB_CHAT, false, 'omnibox', REALTIME),
      'report_progress',
    );
    assert.deepStrictEqual(await tool.execute({ progress: 'Checked two branches.' }, ctx()), {
      output: 'Not available in this turn: the visitor is not listening by voice.',
    });
  });

  it('reports progress on a phone turn', async () => {
    const tool = toolNamed(await chatTools('web', PHONE, true, 'phone'), 'report_progress');
    assert.deepStrictEqual(await tool.execute({ progress: 'Checked two branches.' }, ctx()), {
      output: 'Reported.',
      progress: { text: 'Checked two branches.' },
    });
  });

  it('declines separate UI speech while the visitor is talking by voice', async () => {
    const tool = toolNamed(await chatTools('web', WEB_CHAT, true), 'playVoiceAssistance');
    assert.deepStrictEqual(await tool.execute({ text: 'We open at nine.' }, ctx()), {
      output:
        'Not available in this turn: the visitor is talking by voice, so your reply is already spoken.',
    });
  });

  it('speaks the answer through the UI on a typed turn', async () => {
    const tool = toolNamed(await chatTools('web', WEB_CHAT, false), 'playVoiceAssistance');
    assert.deepStrictEqual(await tool.execute({ text: 'We open at nine.' }, ctx()), {
      output: 'We open at nine.',
      uiProps: { text: 'We open at nine.' },
    });
  });
});

describe('ToolRegistryFactory provider input schemas', () => {
  it('gives no tool a top-level allOf, anyOf or oneOf in its input schema', async () => {
    const tools = await webChatToolsWithSessionState();
    assert.ok(names(tools).includes('InspectSurface'), 'surface inspection is registered');
    assert.ok(
      names(tools).some((name) => name.startsWith('Render')),
      'render tools are registered',
    );
    const offenders: string[] = [];
    for (const tool of tools) {
      const schema = await providerInputSchema(tool);
      assert.ok(isRecord(schema), `${tool.getName()} has an object input schema`);
      for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
        if (Object.hasOwn(schema, keyword)) {
          offenders.push(`${tool.getName()}.${keyword}`);
        }
      }
    }
    assert.deepStrictEqual(offenders, []);
  });
});

describe('ToolRegistryFactory render tool', () => {
  async function renderTools(mode: RenderCatalogMode | undefined): Promise<ToolModel[]> {
    const tools = await webChatToolsWithSessionState(mode);
    return tools.filter((tool) => tool.getComponentName() === 'Surface');
  }

  it('registers exactly one render tool, RenderSurface', async () => {
    const tools = await webChatToolsWithSessionState();
    const render = tools.filter((tool) => tool.getComponentName() === 'Surface');
    assert.deepStrictEqual(names(render), ['RenderSurface']);
    assert.deepStrictEqual(
      names(tools).filter((name) => /^Render(?!Surface$)/.test(name)),
      [],
    );
  });

  it('lists every component with its props by default', async () => {
    const [render] = await renderTools(undefined);
    assert.ok(render);
    assert.ok(render.getDescription().includes('- chartType: bar|line|area|pie (required)'));
  });

  it('lists only component names and purposes in index mode', async () => {
    const [render] = await renderTools('index');
    assert.ok(render);
    assert.ok(render.getDescription().includes('- Chart: '));
    assert.ok(!render.getDescription().includes('chartType:'));
  });
});

describe('template surface contracts', () => {
  it('have no shape problems, including render tool names in model-facing text', () => {
    assert.deepStrictEqual(ToolRegistryFactory.getSurfaceContractProblems(), {
      agent: [],
      builtin: [],
    });
  });
});
