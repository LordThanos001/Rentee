import { scriptedModel } from '../../../vendor/agent-library/test-utils/scripted-model.ts';
import type { IToolRegistry } from '../agent/agent-library.ts';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import {
  AgentFactory,
  DefaultPresenter,
  InMemoryStateBackend,
  StateTree,
  ToolLoopAgentRunner,
  ToolModel,
  ToolRegistry,
  defaultPolicies,
} from '../agent/agent-library.ts';
import { ModelProviderService } from '../agent/model-provider.service.ts';
import { resolveRunModelSettings } from '../agent/agent-model-settings.ts';
import type { RecordsTransport } from '../records/records-client.ts';
import { MCPServerRegistry } from '../tools/mcp-server.registry.ts';
import { AgentStorageFactoryService } from '../../services/agent-storage-factory.service.ts';
import { isRecord } from '../../util/type-guards.ts';
import {
  type AgentRunPresentationCapability,
  DEFAULT_AGENT_RUN_PRESENTATION,
  SCREENLESS_AGENT_RUN_PRESENTATION,
} from './agent-run-presentation.ts';
import type { SessionLocaleRuntime } from './session-locale-runtime.ts';
import {
  applyToolDiscovery,
  DISCOVERY_GROUPS,
  EAGER_CORE,
  presentRuntimeTools,
} from './tool-discovery-policy.ts';
import {
  sessionCanCarryVoice,
  sessionCanHearProgress,
  ToolRegistryFactory,
} from './tool-registry.factory.ts';
import { DEFAULT_BROWSER_VOICE_MODEL } from '../config-bridge.ts';
import type { TurnChannel } from '../../ws/resolve-turn-channel.ts';

const ACCESS_KEY = 'eyJhbGciOiJub25lIn0.eyJhZ2VudElkIjoiYWdlbnQtMSJ9.';

const noCollections: RecordsTransport = {
  async ask(payload) {
    const declarations = isRecord(payload) && payload.type === 'records:declarations';
    return JSON.parse(JSON.stringify(declarations ? { collections: [] } : { records: [] }));
  },
};

const englishLocale: SessionLocaleRuntime = {
  current: () => ({ messageLocale: 'en', formatLocale: 'en-US', source: 'navigator', revision: 1 }),
  propose: async () => ({
    messageLocale: 'en',
    formatLocale: 'en-US',
    source: 'navigator',
    revision: 1,
  }),
  stableUi: () => ({ status: 'active', attachmentCount: 1 }),
  format: (messageId) => messageId,
};

async function freshRegistry(turn: {
  channel: TurnChannel;
  runPresentation: AgentRunPresentationCapability;
  voiceActive: boolean;
}): Promise<ToolRegistry> {
  const storage = new AgentStorageFactoryService({
    apiBaseUrl: 'http://127.0.0.1:9',
    modelAccessToken: ACCESS_KEY,
  });
  return ToolRegistryFactory.createToolRegistry(
    'openai.gpt-6-astra',
    new ModelProviderService({ baseUrl: 'http://127.0.0.1:9/api/gateway', accessKey: ACCESS_KEY }),
    storage,
    new MCPServerRegistry({ loadEnabledServers: () => ({}) }),
    new StateTree(new InMemoryStateBackend()),
    undefined,
    new AgentFactory({
      runner: new ToolLoopAgentRunner(),
      presenter: new DefaultPresenter(),
      policies: defaultPolicies,
    }),
    'session-1',
    noCollections,
    {
      voiceCapable: sessionCanCarryVoice(undefined),
      progressAudible: sessionCanHearProgress({
        sessionType: undefined,
        channel: turn.channel,
        browserVoiceModel: DEFAULT_BROWSER_VOICE_MODEL,
      }),
      voiceActive: turn.voiceActive,
      runPresentation: turn.runPresentation,
      sessionLocale: englishLocale,
      memories: [],
    },
  );
}

function defaultBrowserRegistry(): Promise<ToolRegistry> {
  return freshRegistry({
    channel: 'omnibox',
    runPresentation: DEFAULT_AGENT_RUN_PRESENTATION,
    voiceActive: false,
  });
}

function phoneRegistry(): Promise<ToolRegistry> {
  return freshRegistry({
    channel: 'phone',
    runPresentation: SCREENLESS_AGENT_RUN_PRESENTATION,
    voiceActive: true,
  });
}

function fixtureTool(name: string): ToolModel {
  return new ToolModel({
    name,
    description: `${name} test tool`,
    toolType: 'function',
    parametersSchema: z.object({}),
  });
}

function names(registry: IToolRegistry): string[] {
  return registry.getAllTools().map((tool) => tool.getName());
}

function deferred(registry: IToolRegistry): Record<string, string> {
  return Object.fromEntries(
    registry
      .getAllTools()
      .flatMap((tool) => (tool.discovery ? [[tool.getName(), tool.discovery.group.name]] : [])),
  );
}

function searchMenu(registry: IToolRegistry): unknown {
  const search = registry.getToolByName('tool_search')?.getAiSdkTool();
  assert.ok(search?.type === 'provider');
  const parameters = search.args.parameters;
  assert.ok(isRecord(parameters) && isRecord(parameters.properties));
  const namespaces = parameters.properties.namespaces;
  assert.ok(isRecord(namespaces) && isRecord(namespaces.items));
  return namespaces.items.enum;
}

describe('tool discovery policy', () => {
  it('puts every tool of a fresh default browser or phone registry in a group or the eager core', async () => {
    const browser = names(await defaultBrowserRegistry());
    const phone = names(await phoneRegistry());
    const registered = [...new Set([...browser, ...phone])];
    const classified: readonly string[] = [
      ...EAGER_CORE,
      ...Object.values(DISCOVERY_GROUPS).flatMap((group) => group.members),
    ];

    assert.deepStrictEqual(
      [...browser].sort(),
      [
        'createSchedule',
        'deep_research',
        'deleteSchedule',
        'filesystem',
        'firecrawl_scrape',
        'firecrawl_session',
        'getCurrentTime',
        'Grep',
        'InspectSurface',
        'listSchedules',
        'manageRecords',
        'nanobanana',
        'persistToMemoryBank',
        'playVoiceAssistance',
        'RenderSurface',
        'SetSessionLocale',
        'Subagent',
        'updateSchedule',
        'useAgent',
        'web_search',
      ].sort(),
    );
    assert.deepStrictEqual(
      phone.filter((name) => !browser.includes(name)),
      ['report_progress'],
    );
    assert.deepStrictEqual(
      registered.filter((name) => !classified.includes(name)),
      [],
    );
    assert.deepStrictEqual(
      classified.filter((name) => !registered.includes(name)),
      [],
    );
  });

  it('selects native search from the resolved adapter, model and replay mode', () => {
    const stateless = resolveRunModelSettings('openai.gpt-6-astra', 'agent-1', undefined);
    const stored = resolveRunModelSettings('openai.gpt-6-astra', 'agent-1', {
      providerOptions: { openai: { store: true } },
    });
    const cases = [
      ['bedrock-mantle.responses', 'openai.gpt-6-astra', stateless, 'openai.tool_search'],
      ['bedrock-mantle.responses', 'openai.gpt-6-luna', stateless, 'openai.tool_search'],
      ['bedrock-mantle.responses', 'openai.gpt-6-astra', stored, undefined],
      ['openai.responses', 'gpt-5.5', stateless, 'openai.tool_search'],
      ['openai.responses', 'gpt-5.5', stored, undefined],
      ['openai.responses', 'gpt-6-sol', stateless, undefined],
      [
        'bedrock.anthropic.messages',
        'global.anthropic.claude-sonnet-5',
        undefined,
        'anthropic-client',
      ],
      ['anthropic.messages', 'claude-sonnet-5', undefined, 'anthropic-client'],
      ['amazon-bedrock', 'global.anthropic.claude-sonnet-5', undefined, undefined],
      ['google.vertex.chat', 'gpt-5.5', stateless, undefined],
    ] as const;
    const authorized = new ToolRegistry([fixtureTool('RenderSurface'), fixtureTool('web_search')]);
    for (const [provider, modelId, settings, expected] of cases) {
      const registry = presentRuntimeTools({
        model: scriptedModel([], { provider, modelId }),
        providerOptions: settings?.providerOptions,
        registry: authorized,
      });
      const search = registry.getToolByName('tool_search')?.getAiSdkTool();
      let actual: string | undefined;
      if (search) actual = search.type === 'provider' ? search.id : 'anthropic-client';
      assert.equal(
        actual,
        expected,
        `${provider}/${modelId}, store=${settings?.providerOptions?.openai?.store}`,
      );
      assert.equal(registry.getToolByName('web_search')?.discovery !== undefined, !!expected);
      assert.equal(registry.getToolByName('RenderSurface')?.discovery, undefined);
    }
    assert.equal(authorized.getToolByName('web_search')?.discovery, undefined);
  });

  it('defers the specialists of a default browser registry and leaves the core eager', async () => {
    let registry: IToolRegistry = await defaultBrowserRegistry();
    registry = applyToolDiscovery(registry, 'openai-client-search');

    assert.deepStrictEqual(deferred(registry), {
      createSchedule: 'schedules',
      deep_research: 'research',
      deleteSchedule: 'schedules',
      firecrawl_scrape: 'browsing',
      firecrawl_session: 'browsing',
      listSchedules: 'schedules',
      nanobanana: 'images',
      playVoiceAssistance: 'speech',
      Subagent: 'delegation',
      updateSchedule: 'schedules',
      useAgent: 'agents',
      web_search: 'research',
    });
    assert.equal(registry.getToolByName('tool_search')?.getToolType(), 'tool_search');
  });

  it('keeps progress reports eager on a phone call while the specialists are deferred', async () => {
    let registry: IToolRegistry = await phoneRegistry();
    registry = applyToolDiscovery(registry, 'openai-client-search');

    assert.ok(names(registry).includes('report_progress'));
    assert.deepStrictEqual(deferred(registry), {
      createSchedule: 'schedules',
      deep_research: 'research',
      deleteSchedule: 'schedules',
      firecrawl_scrape: 'browsing',
      firecrawl_session: 'browsing',
      listSchedules: 'schedules',
      nanobanana: 'images',
      Subagent: 'delegation',
      updateSchedule: 'schedules',
      useAgent: 'agents',
      web_search: 'research',
    });
  });

  it('offers only the groups this run registered', () => {
    let registry: IToolRegistry = new ToolRegistry([
      fixtureTool('RenderSurface'),
      fixtureTool('web_search'),
    ]);
    registry = applyToolDiscovery(registry, 'openai-client-search');

    assert.deepStrictEqual(searchMenu(registry), ['research']);
  });

  it('keeps non-MCP tools eager without adding portable search', () => {
    let registry: IToolRegistry = new ToolRegistry([
      fixtureTool('RenderSurface'),
      fixtureTool('web_search'),
    ]);
    registry = applyToolDiscovery(registry, 'portable');

    assert.deepStrictEqual(names(registry), ['RenderSurface', 'web_search']);
    assert.deepStrictEqual(deferred(registry), {});
  });

  it('removes inherited native helpers in a fallback view without mutating its source', () => {
    const authorized = new ToolRegistry([fixtureTool('RenderSurface'), fixtureTool('web_search')]);
    const native = applyToolDiscovery(authorized, 'openai-client-search');
    const fallback = applyToolDiscovery(native, 'portable');
    assert.deepStrictEqual(names(fallback), ['RenderSurface', 'web_search']);
    assert.deepStrictEqual(deferred(fallback), {});
    assert.ok(native.getToolByName('tool_search'));
    assert.equal(native.getToolByName('web_search')?.discovery?.group.name, 'research');
    assert.equal(authorized.getToolByName('web_search')?.discovery, undefined);
  });
});
