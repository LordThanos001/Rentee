import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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
import { AGENT_CONFIG } from '../../config.ts';
import { AgentStorageFactoryService } from '../../services/agent-storage-factory.service.ts';
import OpenAIAudioService from '../../services/openai-audio.ts';
import { TurnModelRoute } from '../agent/turn-model-route.ts';
import { MCPServerRegistry } from '../tools/mcp-server.registry.ts';
import { MessagingService } from './messaging.service.ts';

const API_BASE_URL = 'http://127.0.0.1:9';
const LUNA = 'openai.gpt-6-luna';

function accessToken(): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode({ agentId: 'route0001', env: 'preview' })}.test`;
}

class InMemoryStorageFactory extends AgentStorageFactoryService {
  override createStorage(): AgentStorage {
    return new AgentStorage({ adapters: [{ name: 'local', adapter: new InMemoryAdapter() }] });
  }
}

describe('MessagingService turn model', () => {
  it('builds the turn on the routed model and asks again once the turn ends', async () => {
    const routeRequests: string[] = [];
    const route = new TurnModelRoute({
      gatewayBaseUrl: `${API_BASE_URL}/api/gateway`,
      accessKey: 'key',
      fetch: async (url) => {
        routeRequests.push(String(url));
        return Response.json({ modelId: LUNA });
      },
    });
    await route.refresh(AGENT_CONFIG.modelId);

    const requestedModels: string[] = [];
    const model = new ScriptedModel([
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
    ]);
    const tree = new StateTree(new InMemoryStateBackend());
    const sessions = new SessionManager(tree);
    await sessions.getOrCreate('session-1', 'web');
    const service = new MessagingService({
      audioService: new OpenAIAudioService({
        connectionParams: { apiKey: 'test', baseURL: `${API_BASE_URL}/openai/v1` },
        enableAudioPreview: false,
        enableProcessing: false,
      }),
      modelProvider: {
        getModel: async (name: string) => {
          requestedModels.push(name);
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
      turnModelRoute: route,
    });

    const result = await service.sendMessage({
      configId: 'route0001',
      message: { type: 'TXT', content: 'Hi' },
      instruction: 'You are the assistant.',
      sessionKey: 'session-1',
      metadata: { channel: 'omnibox' },
      files: [],
      memories: [],
    });
    for await (const _ of result.stream) {
    }
    await result.done;
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(requestedModels[0], LUNA);
    assert.ok(!requestedModels.includes(AGENT_CONFIG.modelId));
    assert.equal(routeRequests.length, 2, 'one start-up answer, one after the turn');
  });
});
