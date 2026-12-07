import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { LanguageModelV3FunctionTool, LanguageModelV3ProviderTool } from '@ai-sdk/provider';
import {
  AgentFactory,
  AgentStorage,
  DefaultPresenter,
  defaultPolicies,
  InMemoryStateBackend,
  SessionManager,
  StateTree,
  ToolLoopAgentRunner,
} from '../agent/agent-library.ts';
import { ScriptedModel } from '../../../vendor/agent-library/test-utils/scripted-model.ts';
import { InMemoryAdapter } from '../../../vendor/agent-library/storage/adapters/in-memory.adapter.ts';
import { AgentStorageFactoryService } from '../../services/agent-storage-factory.service.ts';
import OpenAIAudioService from '../../services/openai-audio.ts';
import { MCPServerRegistry } from '../tools/mcp-server.registry.ts';
import { MessagingService } from './messaging.service.ts';
import { SCREENLESS_AGENT_RUN_PRESENTATION } from './agent-run-presentation.ts';
import { agentConfig } from '../config-bridge.ts';

const API_BASE_URL = 'http://127.0.0.1:9';
const originalConfig = { ...agentConfig() };

beforeEach(() => {
  const config = agentConfig();
  delete config.reasoningEffort;
  delete config.verbosity;
  delete config.processingTier;
});

afterEach(() => {
  Object.assign(agentConfig(), originalConfig);
});

function accessToken(): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode({ agentId: 'discovery01', env: 'preview' })}.test`;
}

class InMemoryStorageFactory extends AgentStorageFactoryService {
  override createStorage(): AgentStorage {
    return new AgentStorage({ adapters: [{ name: 'local', adapter: new InMemoryAdapter() }] });
  }
}

const MANTLE = { provider: 'bedrock-mantle.responses', modelId: 'openai.gpt-6-astra' };
const BEDROCK_CLAUDE = {
  provider: 'bedrock.anthropic.messages',
  modelId: 'global.anthropic.claude-opus-5-5',
};

async function firstRequestToolDefinitions(
  sessionType: 'api' | undefined,
  channel: 'omnibox' | 'phone',
  route: { provider: string; modelId: string },
): Promise<Array<LanguageModelV3FunctionTool | LanguageModelV3ProviderTool>> {
  agentConfig().modelId = route.modelId;
  const phone = channel === 'phone';
  const model = new ScriptedModel(
    phone
      ? [{ text: 'Hello.' }]
      : [
          {
            toolCalls: [
              {
                toolName: 'RenderSurface',
                input: {
                  surfaceId: 'answer',
                  sections: [{ component: 'TextBlock', props: { message: 'Hello.' } }],
                  finishTurn: true,
                },
              },
            ],
          },
          { text: 'Hello.' },
        ],
    route,
  );
  const tree = new StateTree(new InMemoryStateBackend());
  const sessions = new SessionManager(tree);
  await sessions.getOrCreate('session-1', sessionType ?? 'web');
  const service = new MessagingService({
    audioService: new OpenAIAudioService({
      connectionParams: { apiKey: 'test', baseURL: `${API_BASE_URL}/openai/v1` },
      enableAudioPreview: false,
      enableProcessing: false,
    }),
    modelProvider: {
      getModel: async (modelId) => {
        assert.equal(modelId, route.modelId);
        return model;
      },
    },
    instructionService: { getInstruction: () => 'You are the assistant.' },
    agentFactory: new AgentFactory({
      runner: new ToolLoopAgentRunner(),
      presenter: new DefaultPresenter(),
      policies: defaultPolicies,
    }),
    storageFactory: new InMemoryStorageFactory({
      apiBaseUrl: API_BASE_URL,
      modelAccessToken: accessToken(),
    }),
    mcpRegistry: new MCPServerRegistry({ loadEnabledServers: () => ({}) }),
    sessionManager: sessions,
    stateTree: tree,
  });

  const result = await service.sendMessage({
    configId: 'discovery01',
    message: { type: 'TXT', content: 'Hi' },
    instruction: 'You are the assistant.',
    sessionKey: 'session-1',
    metadata: { channel },
    files: [],
    memories: [],
    ...(sessionType ? { sessionType } : {}),
    ...(phone ? { runPresentation: SCREENLESS_AGENT_RUN_PRESENTATION } : {}),
  });
  for await (const _ of result.stream) {
  }
  await result.done;
  return model.calls[0]?.options.tools ?? [];
}

/** The tool names of the first request a turn sends on the selected Mantle model. */
async function firstRequestTools(
  sessionType: 'api' | undefined,
  channel: 'omnibox' | 'phone' = 'omnibox',
): Promise<string[]> {
  return (await firstRequestToolDefinitions(sessionType, channel, MANTLE)).map((tool) => tool.name);
}

async function claudeCatalog(
  channel: 'omnibox' | 'phone',
  sessionType: 'api' | undefined = undefined,
): Promise<{ eager: string[]; deferred: string[] }> {
  const tools = await firstRequestToolDefinitions(sessionType, channel, BEDROCK_CLAUDE);
  const deferred = (tool: LanguageModelV3FunctionTool | LanguageModelV3ProviderTool) =>
    tool.type === 'function' && tool.providerOptions?.anthropic?.deferLoading === true;
  return {
    eager: tools.filter((tool) => !deferred(tool)).map((tool) => tool.name),
    deferred: tools.filter(deferred).map((tool) => tool.name),
  };
}

describe('MessagingService tool discovery', () => {
  it('sends a browser turn on Mantle the eager core and the search tool', async () => {
    assert.deepStrictEqual(await firstRequestTools(undefined), [
      'filesystem',
      'getCurrentTime',
      'Grep',
      'InspectSurface',
      'persistToMemoryBank',
      'RenderSurface',
      'tool_search',
    ]);
  });

  it('sends a phone turn on Mantle the eager core with progress reports and the search tool', async () => {
    assert.deepStrictEqual(await firstRequestTools(undefined, 'phone'), [
      'filesystem',
      'getCurrentTime',
      'Grep',
      'report_progress',
      'tool_search',
    ]);
  });

  it('sends a browser turn on Bedrock Claude the eager core, the search tool and deferred specialists', async () => {
    assert.deepStrictEqual(await claudeCatalog('omnibox'), {
      eager: [
        'filesystem',
        'getCurrentTime',
        'Grep',
        'InspectSurface',
        'persistToMemoryBank',
        'RenderSurface',
        'tool_search',
      ],
      deferred: [
        'createSchedule',
        'deleteSchedule',
        'firecrawl_scrape',
        'firecrawl_session',
        'listSchedules',
        'nanobanana',
        'playVoiceAssistance',
        'Subagent',
        'updateSchedule',
        'useAgent',
      ],
    });
  });

  it('sends a phone turn on Bedrock Claude progress reports eager', async () => {
    const { eager } = await claudeCatalog('phone');
    assert.deepStrictEqual(eager, [
      'filesystem',
      'getCurrentTime',
      'Grep',
      'report_progress',
      'tool_search',
    ]);
  });

  it('uses the native eager core and search helper in an HTTP api run', async () => {
    assert.deepStrictEqual(await firstRequestTools('api'), await firstRequestTools(undefined));
  });
  it('uses Claude native discovery for an HTTP api run as well as browser chat', async () => {
    const browser = await claudeCatalog('omnibox');
    assert.deepStrictEqual(await claudeCatalog('omnibox', 'api'), {
      ...browser,
      deferred: browser.deferred.filter((name) => name !== 'playVoiceAssistance'),
    });
  });
});
