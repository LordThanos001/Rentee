/**
 * ToolRegistryFactory
 *
 * Produces tools for dev-server agent runs. Two entry points:
 *
 *   - createPlatformTools(): dev-server-specific tools only (MCP, web search,
 *     NanoBanana, etc.). Wire this as `buildRuntimeTools` in createAgent() —
 *     built-ins are composed by agent-library.
 *
 *   - createToolRegistry(): full registry including agent-library built-ins.
 *     Used by MessagingService's chat path, which goes through
 *     agentFactory.create() directly and doesn't benefit from createAgent's
 *     runtime hook.
 */
import { ToolRegistry } from '../tools/tool.registry.ts';
import { PlayVoiceAssistanceTool } from '../tools/impl/assistant-voice.tool.ts';
import {
  SearchSleepProductsTool,
  SuggestSleepAccessoriesTool,
  PrepareCustomerHandoffTool,
} from '../tools/impl/rentee-sleep.tools.ts';
import WebSearchToolModel from '../tools/impl/web-search-tool.model.ts';
import { WebSearchFallbackTool } from '../tools/impl/web-search-fallback.tool.ts';
import { XaiWebSearchTool } from '../tools/impl/xai-web-search.tool.ts';
import { XaiXSearchTool } from '../tools/impl/xai-x-search.tool.ts';
import { PersistToMemoryBankTool } from '../tools/impl/memory-bank.tool.ts';
import { ReportProgressTool } from '../tools/impl/report-progress.tool.ts';
import type { MCPServerRegistry } from '../tools/mcp-server.registry.ts';
import NanoBananaToolModel from '../tools/impl/nanobanana-tool.model.ts';
import { FirecrawlScrapeTool } from '../tools/impl/firecrawl-scrape.tool.ts';
import { FirecrawlSessionTool } from '../tools/impl/firecrawl-session.tool.ts';
import type { ModelProvider } from '../agent/interfaces.ts';
import { isUiMcpEnabled } from '../tools/mcp-config.ts';
import { FilesystemTool } from '../tools/impl/filesystem.tool.ts';
import { createRenderSurfaceTool } from '../tools/impl/render-surface.tool.ts';
import { renderCatalogMode, type RenderCatalogMode } from '../builtin-catalog/catalog-text.ts';
import { InspectSurfaceTool, SurfaceArtifactReader } from '../tools/impl/inspect-surface.tool.ts';
import { AGENT_SURFACE_CONTRACTS } from '../../surfaces/index.ts';
import { BUILTIN_CATALOG_ID, BUILTIN_SURFACE_CONTRACTS } from '../builtin-catalog/index.ts';
import {
  assembleSurfaceContracts,
  sectionCatalog,
} from '../builtin-catalog/assemble-surface-contracts.ts';
import type { SurfaceContractCatalog } from '../../ws/a2ui-click-resolver.ts';
import {
  type ComponentContract,
  type ContractProblem,
  validateContractShape,
} from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { RecordsClient, type RecordsTransport } from '../records/records-client.ts';
import { resolveRecordsDeclarations } from '../records/records-declarations.resolver.ts';
import { createRecordsTools } from '../tools/impl/records.tool.ts';
import type { AgentStorageFactoryService } from '../../services/agent-storage-factory.service.ts';
import { PublicCdnUploadService } from '../../services/public-cdn-upload.service.ts';
import { UseAgentTool } from '../tools/impl/use-agent.tool.ts';
import {
  getBuiltInTools,
  filterScheduleSafeTools,
  createSubagentTool,
  GrepTool,
  type ToolModel,
  type AgentFactory,
  type StateTree,
} from '../agent/agent-library.ts';
import { getJWTPayload } from '../../util/jwt.ts';
import { DeepResearchToolModel } from '../tools/impl/deep-research-tool.model.ts';
import {
  SUBAGENT_ALLOWED_MODELS,
  SUBAGENT_DEFAULT_MODEL,
  SUBAGENT_MODEL_DESCRIPTION,
  buildSubagentModelResolver,
  type SubagentModelResolver,
} from './subagents/subagent-model-resolver.ts';
import { createAgentSubagents } from './subagents/subagent-factory.ts';
import { createContextManagement } from './context-management.config.ts';
import type { MemoryEntry, SurfaceSnapshot } from '../../types.ts';
import {
  DEFAULT_AGENT_RUN_PRESENTATION,
  type AgentRunPresentationCapability,
} from './agent-run-presentation.ts';
import { SetSessionLocaleTool } from '../tools/impl/set-session-locale.tool.ts';
import type { SessionLocaleRuntime } from './session-locale-runtime.ts';
import type { TurnChannel } from '../../ws/resolve-turn-channel.ts';
import { isLiveVoiceModel } from '../config-bridge.ts';

/**
 * Compaction scope directories must be filesystem-safe. Case-PRESERVING:
 * Anthropic tool-call ids (toolu_...) are case-sensitive, so lowercasing
 * would merge distinct ids into one directory. Underscores stay (today's
 * tooluse_... ids pass through verbatim); anything else maps to '-'.
 */
function sanitizeCompactionScope(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]+/g, '-');
}

/**
 * Per-turn facts the generated tools need, as one object rather than a growing
 * tail of positional booleans.
 */
export interface TurnToolContext {
  /** The session can carry voice, so `playVoiceAssistance` is registered on every turn. */
  voiceCapable?: boolean;
  /**
   * A spoken progress report can reach this session's listener: a phone call, or browser voice
   * on a model that speaks only after the reply is finished. Registers `report_progress`.
   */
  progressAudible?: boolean;
  /** A live voice connection exists for this turn. */
  voiceActive?: boolean;
  /** Trusted authority for context exposure and UI-capable tool grants. */
  runPresentation?: AgentRunPresentationCapability;
  /**
   * Structural state before a render first touches its target. Absent for
   * callers with no live screen source (HTTP, MCP, trigger, cron).
   */
  getSurfaceSnapshot?: (surfaceId: string) => SurfaceSnapshot;
  /** One durable locale authority for this conversation, when a session runtime is attached. */
  sessionLocale?: SessionLocaleRuntime;
  /** Browser-supplied notes for this turn; absent on runs without visitor context. */
  memories?: readonly MemoryEntry[];
  /**
   * Render catalog disclosure for this build. Absent → the process setting
   * `AGENT_RENDER_CATALOG`; labs and tests pass a mode instead of mutating the environment.
   */
  renderCatalog?: RenderCatalogMode;
}

let processRenderCatalog: RenderCatalogMode | undefined;

/**
 * `AGENT_RENDER_CATALOG` (`full` by default; `index` is an experiment flag), read once on the
 * first registry build rather than at import, so values the settings loader places into the
 * environment at startup still count. That first build freezes the value for the process: a
 * later change to the variable has no effect, so tests and labs pass
 * `TurnToolContext.renderCatalog` instead of setting it.
 */
function renderCatalogSetting(): RenderCatalogMode {
  processRenderCatalog ??= renderCatalogMode(process.env.AGENT_RENDER_CATALOG);
  return processRenderCatalog;
}

/**
 * Whether runs with this presentation get the browser UI tools, the visitor-notes writer among
 * them. It depends only on the agent's UI configuration and the run's UI-effects capability, both
 * fixed for a session, so prompt text derived from it is stable across the session's turns.
 */
export function uiToolsAvailable(runPresentation: AgentRunPresentationCapability): boolean {
  return isUiMcpEnabled() && runPresentation.uiEffects === 'allowed';
}

/**
 * The platform's canonical catalog order: by name, with an `en` locale comparison, so the same
 * set of tools always reaches the model in the same order and keeps its cached prefix.
 */
export function sortToolCatalog(tools: readonly ToolModel[]): ToolModel[] {
  return [...tools].sort((a, b) => a.getName().localeCompare(b.getName(), 'en'));
}

const SESSIONS_WITHOUT_VOICE = new Set(['api', 'trigger', 'schedule']);

/**
 * Whether a chat-path session can carry voice. Browser chat, live voice and phone sessions can;
 * HTTP and MCP api sessions, trigger runs and schedule runs have nobody listening.
 */
export function sessionCanCarryVoice(sessionType: string | undefined): boolean {
  return sessionType === undefined || !SESSIONS_WITHOUT_VOICE.has(sessionType);
}

export function sessionCanHearProgress(session: {
  sessionType: string | undefined;
  channel: TurnChannel | undefined;
  browserVoiceModel: string;
}): boolean {
  if (!sessionCanCarryVoice(session.sessionType)) {
    return false;
  }
  return session.channel === 'phone' || !isLiveVoiceModel(session.browserVoiceModel);
}

export class ToolRegistryFactory {
  /**
   * This agent's render surfaces as `{component, purpose}` pairs, derived
   * from the same contract catalog the Render* tools use (agent zone
   * shadowing builtins — see `assembleSurfaceContracts`). This class is the
   * one sanctioned seam platform code may use to read `src/surfaces/`
   * (`zone-boundary.test.ts`), so callers outside `bl/` (e.g. the voice
   * gateway's grounding) go through here rather than importing the agent
   * anchor directly.
   */
  static getCapabilityCard(): Array<{ component: string; purpose: string }> {
    const surfaceSets = assembleSurfaceContracts(
      AGENT_SURFACE_CONTRACTS,
      BUILTIN_SURFACE_CONTRACTS,
    );
    return Object.values({
      ...surfaceSets.builtinContracts,
      ...surfaceSets.agentContracts,
    }).map((contract) => ({ component: contract.component, purpose: contract.purpose }));
  }

  /**
   * The same catalog keyed by the component name a rendered node carries, for
   * callers that need a contract back from a recorded surface. Goes through
   * this class for the seam reason above.
   */
  static getSurfaceContracts(): SurfaceContractCatalog {
    const surfaceSets = assembleSurfaceContracts(
      AGENT_SURFACE_CONTRACTS,
      BUILTIN_SURFACE_CONTRACTS,
    );
    const catalog: SurfaceContractCatalog = {};
    for (const contract of Object.values({
      ...surfaceSets.builtinContracts,
      ...surfaceSets.agentContracts,
    })) {
      catalog[contract.component] = contract;
    }
    return catalog;
  }

  /**
   * Shape problems in the contracts this agent would register, split by who can
   * fix them: `agent` is the builder's own `src/surfaces/`, `builtin` is ours.
   * Goes through this class for the seam reason above.
   */
  static getSurfaceContractProblems(): { agent: ContractProblem[]; builtin: ContractProblem[] } {
    const surfaceSets = assembleSurfaceContracts(
      AGENT_SURFACE_CONTRACTS,
      BUILTIN_SURFACE_CONTRACTS,
    );
    const collect = (contracts: Record<string, ComponentContract>): ContractProblem[] =>
      Object.values(contracts).flatMap((contract) => validateContractShape(contract));
    return {
      agent: collect(surfaceSets.agentContracts),
      builtin: collect(surfaceSets.builtinContracts),
    };
  }

  /**
   * Dev-server platform tools only — NO agent-library built-ins.
   *
   * Use as the `buildRuntimeTools` hook in createAgent(); built-ins
   * (getCurrentTime, schedule tools) are composed automatically by
   * createAgent itself, so including them here would produce duplicates.
   */
  static async createPlatformTools(
    modelName: string,
    modelProvider: ModelProvider,
    storageFactory: AgentStorageFactoryService,
    mcpRegistry: MCPServerRegistry,
    agentFactory?: AgentFactory,
    sessionKey?: string,
    stateTree?: StateTree | null,
    recordsTransport?: RecordsTransport | null,
    turnContext?: TurnToolContext,
  ): Promise<ToolModel[]> {
    const voiceCapable = turnContext?.voiceCapable ?? false;
    const voiceActive = turnContext?.voiceActive ?? false;
    const getSurfaceSnapshot = turnContext?.getSurfaceSnapshot;
    const runPresentation = turnContext?.runPresentation ?? DEFAULT_AGENT_RUN_PRESENTATION;
    const tools: ToolModel[] = [];
    const add = (tool: ToolModel) => tools.push(tool);

    add(new SearchSleepProductsTool());
    add(new SuggestSleepAccessoriesTool());
    add(new PrepareCustomerHandoffTool());

    if (turnContext?.sessionLocale) {
      add(new SetSessionLocaleTool(turnContext.sessionLocale));
    }

    add(new FilesystemTool({ storageFactory, sessionKey }));
    add(
      new GrepTool({
        agentStorage: storageFactory.getStorage(sessionKey),
        description:
          'Search for text patterns across agent storage using regex (grep). ' +
          'Branches searched by default: source/ (project files), common/ (shared files), ' +
          'private/ (this session), tool-results/ (stored tool results). ' +
          'Use "path" to scope the search to a branch or subpath. ' +
          'For earlier conversation details search history/ explicitly, or read history/index.md. ' +
          'Long lines are returned as a bounded excerpt, matches and context alike.',
      }),
    );
    if (runPresentation.uiEffects === 'allowed') {
      const surfaceSets = assembleSurfaceContracts(
        AGENT_SURFACE_CONTRACTS,
        BUILTIN_SURFACE_CONTRACTS,
      );
      const catalog = sectionCatalog(surfaceSets);
      const reader =
        stateTree && sessionKey ? new SurfaceArtifactReader(stateTree, sessionKey) : null;
      add(new InspectSurfaceTool(reader, catalog));
      // Renderer-less channels may still emit markdown-backed surfaces. Only
      // the trusted UI-effects capability removes these tools altogether.
      add(
        createRenderSurfaceTool({
          agentContracts: surfaceSets.agentContracts,
          builtinContracts: surfaceSets.builtinContracts,
          catalogId: BUILTIN_CATALOG_ID,
          mode: turnContext?.renderCatalog ?? renderCatalogSetting(),
          stateTree,
          sessionKey,
          getSurfaceSnapshot,
          localization: turnContext?.sessionLocale,
        }),
      );
    }

    if (recordsTransport) {
      const records = new RecordsClient(recordsTransport, {
        ...(sessionKey !== undefined && { sessionId: sessionKey }),
      });
      for (const tool of createRecordsTools(records, await resolveRecordsDeclarations(records))) {
        add(tool);
      }
    }

    if (turnContext?.progressAudible) {
      add(new ReportProgressTool({ voiceActive, voiceOutput: runPresentation.voiceOutput }));
    }

    if (uiToolsAvailable(runPresentation)) {
      if (voiceCapable) {
        add(new PlayVoiceAssistanceTool({ voiceActive }));
      }
      add(new PersistToMemoryBankTool(turnContext?.memories ?? []));
    }

    if (modelName.startsWith('gpt') || modelName.startsWith('o3') || modelName.startsWith('o4')) {
      const openai = modelProvider.getOpenAIProvider?.();
      if (openai) {
        add(new WebSearchToolModel({ provider: openai }));
      }
    }
    if (
      modelName.startsWith('claude') ||
      modelName.startsWith('global.anthropic.') ||
      modelName.startsWith('openai.')
    ) {
      const vertex = modelProvider.getVertexProvider?.();
      if (vertex) {
        add(new WebSearchFallbackTool({ provider: vertex }));
      }
    }
    if (modelName.startsWith('gemini')) {
      const vertex = modelProvider.getVertexProvider?.();
      if (vertex) {
        add(new WebSearchFallbackTool({ provider: vertex }));
      }
    }
    if (modelName.startsWith('grok')) {
      const xai = modelProvider.getXaiProvider?.();
      if (xai) {
        add(new XaiWebSearchTool({ provider: xai }));
        add(new XaiXSearchTool({ provider: xai }));
      }
    }

    const cdnUploadService = new PublicCdnUploadService({
      apiBaseUrl: storageFactory.getApiBaseUrl(),
      accessKey: storageFactory.getAccessKey(),
    });
    add(new NanoBananaToolModel({ modelProvider, cdnUploadService }));

    add(
      new FirecrawlScrapeTool({
        apiBaseUrl: storageFactory.getApiBaseUrl(),
        accessKey: storageFactory.getAccessKey(),
      }),
    );

    add(
      new FirecrawlSessionTool({
        apiBaseUrl: storageFactory.getApiBaseUrl(),
        accessKey: storageFactory.getAccessKey(),
      }),
    );

    try {
      const platformBaseUrl = storageFactory.getApiBaseUrl();
      const modelAccessKey = storageFactory.getAccessKey();
      const { agentId } = getJWTPayload<{ agentId: string }>(modelAccessKey);
      add(new UseAgentTool({ platformBaseUrl, modelAccessKey, agentId }));
    } catch (error) {
      console.warn('[ToolRegistryFactory] Failed to register UseAgentTool:', error);
    }

    try {
      const mcpTools = await mcpRegistry.getAllTools();
      console.log(
        `[ToolRegistryFactory] Loaded ${mcpTools.length} tools from ${mcpRegistry.getServerCount()} MCP servers`,
      );
      for (const tool of mcpTools) {
        tools.push(tool);
      }
    } catch (error) {
      console.error('[ToolRegistryFactory] Failed to load MCP server tools:', error);
    }

    if (agentFactory) {
      const vertex = modelProvider.getVertexProvider?.();
      if (vertex) {
        add(new DeepResearchToolModel({ agentFactory, provider: vertex }));
      }
    }

    return sortToolCatalog(tools);
  }

  /**
   * Full registry: built-ins + platform tools.
   *
   * Applies the schedule mutation recursion guard when sessionType === 'schedule'.
   *
   * Used by MessagingService chat path. Channels/triggers/schedules that run
   * via createAgent's hook (wired in container.ts) should use createPlatformTools
   * instead to avoid duplicating built-ins.
   */
  static async createToolRegistry(
    modelName: string,
    modelProvider: ModelProvider,
    storageFactory: AgentStorageFactoryService,
    mcpRegistry: MCPServerRegistry,
    stateTree?: StateTree | null,
    sessionType?: string,
    agentFactory?: AgentFactory,
    sessionKey?: string,
    recordsTransport?: RecordsTransport | null,
    turnContext?: TurnToolContext,
  ): Promise<ToolRegistry> {
    const builtIns = getBuiltInTools(stateTree);
    const platformTools = await ToolRegistryFactory.createPlatformTools(
      modelName,
      modelProvider,
      storageFactory,
      mcpRegistry,
      agentFactory,
      sessionKey,
      stateTree,
      recordsTransport,
      turnContext,
    );

    const combined = [...builtIns, ...platformTools];
    const tools = sortToolCatalog(
      sessionType === 'schedule' ? filterScheduleSafeTools(combined) : combined,
    );
    const toolRegistry = new ToolRegistry(tools);

    // Subagent tool — delegates focused tasks to sub-agents. Must be built
    // LAST: the child registry is a filtered snapshot of the parent, so every
    // inherited tool must already be in `toolRegistry` by this point; the
    // returned registry then places it in catalog order. Skipped
    // for schedule sessions alongside the existing schedule-safety filter —
    // a child agent could do arbitrary things that we do not want in a
    // schedule-mutation context.
    if (agentFactory && sessionType !== 'schedule') {
      try {
        const defaultModel = await modelProvider.getModel(modelName);
        let subagentAgentId: string | undefined;
        try {
          subagentAgentId = getJWTPayload<{ agentId: string }>(
            storageFactory.getAccessKey(),
          ).agentId;
        } catch (error) {
          console.warn(
            '[ToolRegistryFactory] Could not extract agentId for subagent traces:',
            error,
          );
        }
        // Gateway-routed base URL — `/api/gateway` is the prefix `ModelProviderService`
        // also uses (see container.ts:163-169). Required by the code-executor's
        // `toModelOutput` hook to hit `/anthropic/v1/files/...` through the
        // platform gateway when downloading file_ids produced by `code_execution`.
        const gatewayBaseUrl = `${storageFactory.getApiBaseUrl()}/api/gateway`;
        // Built once and shared: the optional subagents (code-executor,
        // page-fetcher) and the Subagent tool's model-override param both use it.
        // A build failure is non-fatal — subagents then run on their default model.
        let modelResolver: SubagentModelResolver | null = null;
        try {
          modelResolver = await buildSubagentModelResolver(modelProvider);
        } catch (error) {
          console.warn(
            '[ToolRegistryFactory] Failed to build subagent model resolver; subagents run on defaults only:',
            error,
          );
        }
        const subagentConfigs = await createAgentSubagents({
          parentRegistry: toolRegistry,
          defaultModel,
          modelResolver,
          modelProvider,
          storageFactory,
          gatewayBaseUrl,
          accessKey: storageFactory.getAccessKey(),
          agentId: subagentAgentId,
        });
        const subagentStorage = storageFactory.getStorage(sessionKey);
        for (const subagentConfig of subagentConfigs) {
          const subagentModelId = subagentConfig.model.modelId;
          const buildSubagentContextManagement = (compactionScope: string, modelName: string) =>
            createContextManagement({
              modelName,
              storage: subagentStorage,
              sessionKey,
              modelProvider,
              gatewayBaseUrl,
              accessKey: storageFactory.getAccessKey(),
              compactionScope,
            });
          const staticScope = `sub-${sanitizeCompactionScope(subagentConfig.type)}-shared`;
          // Plan and estimator are sized for the model the spawn actually runs on.
          subagentConfig.modelMiddlewares = (spawn) =>
            buildSubagentContextManagement(
              `sub-${sanitizeCompactionScope(spawn.subagentType)}-${sanitizeCompactionScope(spawn.toolCallId)}`,
              spawn.modelId ?? subagentModelId,
            ).modelMiddlewares;
          subagentConfig.fileFirstConfig = buildSubagentContextManagement(
            staticScope,
            subagentModelId,
          ).fileFirstConfig;
          subagentConfig.agentStorage = subagentStorage;
        }
        const subagentTool = createSubagentTool({
          subagents: subagentConfigs,
          agentFactory,
          modelResolver: modelResolver ?? undefined,
          allowedModels: [...SUBAGENT_ALLOWED_MODELS],
          defaultModel: SUBAGENT_DEFAULT_MODEL,
          modelDescription: SUBAGENT_MODEL_DESCRIPTION,
        });
        return new ToolRegistry(sortToolCatalog([...tools, subagentTool]));
      } catch (error) {
        console.warn('[ToolRegistryFactory] Failed to register Subagent tool:', error);
      }
    }

    return toolRegistry;
  }
}
