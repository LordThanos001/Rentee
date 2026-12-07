import assert from 'node:assert';
import { describe, it } from 'node:test';
import type { ModelProvider } from '../agent/interfaces.ts';
import { MCPServerRegistry } from '../tools/mcp-server.registry.ts';
import { AgentStorageFactoryService } from '../../services/agent-storage-factory.service.ts';
import { SCREENLESS_AGENT_RUN_PRESENTATION } from './agent-run-presentation.ts';
import { ToolRegistryFactory, sessionCanHearProgress } from './tool-registry.factory.ts';
import type { SessionLocaleRuntime } from './session-locale-runtime.ts';
import { PersistToMemoryBankTool } from '../tools/impl/memory-bank.tool.ts';

const unusedModelProvider: ModelProvider = {
  getModel: async () => {
    throw new Error('model lookup is not used while assembling these tools');
  },
};

function dependencies() {
  return {
    storage: new AgentStorageFactoryService({
      apiBaseUrl: 'https://api.example.test',
      modelAccessToken: 'eyJhbGciOiJub25lIn0.eyJhZ2VudElkIjoiYWdlbnQtMSJ9.',
    }),
    mcp: new MCPServerRegistry({ loadEnabledServers: () => ({}) }),
  };
}

describe('ToolRegistryFactory listener grants', () => {
  it('registers progress reports on a phone call without any UI tool', async () => {
    const { storage, mcp } = dependencies();
    const tools = await ToolRegistryFactory.createPlatformTools(
      'test-model',
      unusedModelProvider,
      storage,
      mcp,
      undefined,
      'session-1',
      undefined,
      undefined,
      {
        voiceCapable: true,
        progressAudible: sessionCanHearProgress({
          sessionType: undefined,
          channel: 'phone',
          browserVoiceModel: 'gpt-live-1',
        }),
        voiceActive: true,
        runPresentation: SCREENLESS_AGENT_RUN_PRESENTATION,
      },
    );

    assert.strictEqual(
      tools.some((tool) => tool.getName() === 'report_progress'),
      true,
    );
    assert.strictEqual(
      tools.some((tool) => tool.getName().startsWith('Render')),
      false,
      'speaking to the caller is not a UI effect',
    );
  });
});

describe('ToolRegistryFactory presentation grants', () => {
  it('validates memory amendments against the browser bank supplied for this turn', async () => {
    const { storage, mcp } = dependencies();
    const registry = await ToolRegistryFactory.createToolRegistry(
      'test-model',
      unusedModelProvider,
      storage,
      mcp,
      undefined,
      'web',
      undefined,
      'session-1',
      undefined,
      { memories: [{ id: 'note-1', summary: 'Likes seaside places', timestamp: 1 }] },
    );
    const tool = registry.getToolByName('persistToMemoryBank');
    assert.ok(tool instanceof PersistToMemoryBankTool);
    await assert.rejects(
      tool.execute({ id: 'note-l', summary: 'Likes mountains' }),
      /Unknown visitor note ID/,
    );
    assert.deepStrictEqual(
      (await tool.execute({ id: 'note-1', summary: 'Likes mountains' })).uiProps,
      { operation: 'upsert', id: 'note-1', summary: 'Likes mountains' },
    );
  });

  it('removes every surface tool when UI effects are forbidden', async () => {
    const { storage, mcp } = dependencies();
    const tools = await ToolRegistryFactory.createPlatformTools(
      'test-model',
      unusedModelProvider,
      storage,
      mcp,
      undefined,
      'session-1',
      undefined,
      undefined,
      { runPresentation: SCREENLESS_AGENT_RUN_PRESENTATION },
    );

    assert.strictEqual(
      tools.some((tool) => tool.getName().startsWith('Render')),
      false,
    );
    assert.strictEqual(
      tools.some((tool) => tool.getName() === 'playVoiceAssistance'),
      false,
    );
    assert.strictEqual(
      tools.some((tool) => tool.getName() === 'persistToMemoryBank'),
      false,
    );
  });

  it('preserves markdown-backed surfaces for a renderer-less but UI-capable run', async () => {
    const { storage, mcp } = dependencies();
    const tools = await ToolRegistryFactory.createPlatformTools(
      'test-model',
      unusedModelProvider,
      storage,
      mcp,
      undefined,
      'session-1',
      undefined,
      undefined,
      {
        runPresentation: { screenContext: 'absent', uiEffects: 'allowed' },
      },
    );

    assert.strictEqual(
      tools.some((tool) => tool.getName().startsWith('Render')),
      true,
    );
    assert.strictEqual(
      tools.some((tool) => tool.getName() === 'playVoiceAssistance'),
      false,
      'a run that cannot carry voice has no UI speech',
    );
    assert.strictEqual(
      tools.some((tool) => tool.getName() === 'persistToMemoryBank'),
      true,
    );
  });
});

describe('ToolRegistryFactory locale grants', () => {
  it('grants the typed locale proposal tool only with a session locale authority', async () => {
    const { storage, mcp } = dependencies();
    const runtime: SessionLocaleRuntime = {
      current: () => ({
        messageLocale: 'en',
        formatLocale: 'en',
        source: 'default',
        revision: 0,
      }),
      propose: async () => ({
        messageLocale: 'fr',
        formatLocale: 'fr',
        source: 'explicit',
        revision: 1,
      }),
      stableUi: () => ({ status: 'no-browser', attachmentCount: 0 }),
      format: (messageId) => messageId,
    };
    const withAuthority = await ToolRegistryFactory.createPlatformTools(
      'test-model',
      unusedModelProvider,
      storage,
      mcp,
      undefined,
      'session-1',
      undefined,
      undefined,
      { sessionLocale: runtime },
    );
    const withoutAuthority = await ToolRegistryFactory.createPlatformTools(
      'test-model',
      unusedModelProvider,
      storage,
      mcp,
    );

    assert.strictEqual(
      withAuthority.some((tool) => tool.getName() === 'SetSessionLocale'),
      true,
    );
    assert.strictEqual(
      withoutAuthority.some((tool) => tool.getName() === 'SetSessionLocale'),
      false,
    );
  });
});
