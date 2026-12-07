/**
 * MessagingService
 *
 * Core service for handling agent messaging.
 * Uses agent-library's Agent class for proper multi-turn execution,
 * retry handling, and policy enforcement.
 */
import { randomUUID } from 'node:crypto';
import { parseEmbedContext } from '../../../vendor/agentplace-transport/application-types/assistant-embed.ts';
import { formatWebsiteReference } from '../../../../shared/website-context.ts';
import type { ModelMessage } from '@ai-sdk/provider-utils';

import type { SendMessageParamsT } from '../../types';
import type OpenAIAudioService from '../../services/openai-audio';
import { composeAgentSystemPrompt } from './prompts.ts';
import { VISITOR_CONTEXT_TOOL } from '../tools/impl/memory-bank.tool.ts';
import { decodesFully } from '../tools/impl/file-decode.ts';
import { loadSkillsPrompt } from './skills-loader.ts';

import type { DevServerAppState } from '../agent/agent-state';
import { RequestContext } from '../../context/index.ts';

import { resolveTurnChannel } from '../../ws/resolve-turn-channel.ts';
import {
  ToolRegistryFactory,
  sessionCanCarryVoice,
  sessionCanHearProgress,
  uiToolsAvailable,
} from './tool-registry.factory.ts';
import { agentInferenceConfig, voiceRealtimeModel } from '../config-bridge.ts';
import type { ModelProvider } from '../agent/interfaces';
import { detectProvider } from '../agent/model-provider.service.ts';
import { resolveRunModelSettings } from '../agent/agent-model-settings.ts';
import type { InstructionService } from '../../services/instruction.service';
import type { AgentStorageFactoryService } from '../../services/agent-storage-factory.service';
import type { MCPServerRegistry } from '../tools/mcp-server.registry';

import {
  type AgentFactory,
  CacheBoundary,
  excludedMessageTypesFor,
  modelProtocol,
  ProviderProjectionProcessor,
  SystemPromptProcessor,
  TurnInputProcessor,
  ContentType,
  type AgentContent,
  type Attachment,
  type ContentFile,
  type UserContentInput,
  createTextContent,
  createAudioContent,
  type CancelableStream,
  type AgentRunOutcome,
  type AgentStreamEvent,
  type AguiEvent,
  type ConversationMessage,
  type SessionManager,
  type StateTree,
} from '../agent/agent-library.ts';
import { formatActionLogBlock } from '../action-log/index.ts';
import type { ActionLogEntry } from '../action-log/index.ts';
import { formatA2uiActionBlock } from './a2ui-action-block.ts';
import { createContextManagement } from './context-management.config.ts';
import { resolveHistoryPolicy } from './model-context-plan.ts';
import type { RecordsTransport } from '../records/records-client';
import {
  agentRunPresentationForChannel,
  presentationRecoveryAllowed,
  presentationCompletionAllowed,
  createPresentationStopCondition,
} from './agent-run-presentation.ts';
import { createPresentationDeliveryPolicy } from './presentation-delivery-recovery.ts';
import { createTurnContextComposer, stripReservedContextTags } from './turn-context.ts';
import { presentRuntimeTools } from './tool-discovery-policy.ts';

import type { SessionLocaleRuntime } from './session-locale-runtime.ts';
import {
  formatAgentUserMessage,
  formatServerMessage,
  serverMessages,
} from '../../services/server-localization-messages.ts';
import type { TurnModelRoute } from '../agent/turn-model-route.ts';

/**
 * Result type for sendMessage - returns AgentStreamEvent stream
 */
type SendMessageResultT = {
  id: string;
  stream: CancelableStream<AgentContent>;
  events: AsyncIterable<AgentStreamEvent>;
  agui: AsyncIterable<AguiEvent>;
  done: Promise<AgentRunOutcome>;
};

type MessagingServiceParamsT = {
  audioService: OpenAIAudioService;
  modelProvider: ModelProvider;
  instructionService: InstructionService;
  agentFactory: AgentFactory;
  storageFactory: AgentStorageFactoryService;
  mcpRegistry: MCPServerRegistry;
  sessionManager?: SessionManager | null;
  stateTree?: StateTree | null;
  recordsTransport?: RecordsTransport | null;
  getSessionLocaleRuntime?: (
    sessionKey: string,
    attachmentId?: string,
  ) => SessionLocaleRuntime | undefined;
  turnModelRoute?: TurnModelRoute | null;
};

type ProcessMessageParamsT = Omit<SendMessageParamsT, 'message' | 'userMessageId'> & {
  userQuery: AgentContent;
  userMessageId: string;
  responseId: string;
};

export interface IMessagingService {
  sendMessage(params: SendMessageParamsT): Promise<SendMessageResultT>;
  textToVoice(params: { text: string }): Promise<NodeJS.ReadableStream>;
  textToVoiceBase64(params: { text: string }): Promise<{ data: string }>;
  voiceToText(params: { data: string }): Promise<{ text: string }>;
}

/** The visitor's original input, kept apart from the model-only context around it. */
function userContentInput(
  messageId: string,
  text: string,
  attachments: readonly Attachment[],
): UserContentInput {
  const files = attachments.map(toContentFile);
  return { messageId, text, ...(files.length > 0 ? { files } : {}) };
}

function toContentFile(attachment: Attachment): ContentFile {
  return {
    name: attachment.name,
    type: attachment.type,
    ...(attachment.url ? { url: attachment.url } : {}),
    ...(attachment.description ? { description: attachment.description } : {}),
  };
}

export class MessagingService implements IMessagingService {
  private audioService: OpenAIAudioService;
  private modelProvider: ModelProvider;
  private instructionService: InstructionService;
  private agentFactory: AgentFactory;
  private storageFactory: AgentStorageFactoryService;
  private mcpRegistry: MCPServerRegistry;
  private sessionManager: SessionManager | null;
  private stateTree: StateTree | null;
  private recordsTransport: RecordsTransport | null;
  readonly #getSessionLocaleRuntime:
    | ((sessionKey: string, attachmentId?: string) => SessionLocaleRuntime | undefined)
    | undefined;
  readonly #turnModelRoute: TurnModelRoute | null;

  constructor({
    audioService,
    modelProvider,
    instructionService,
    agentFactory,
    storageFactory,
    mcpRegistry,
    sessionManager,
    stateTree,
    recordsTransport,
    getSessionLocaleRuntime,
    turnModelRoute,
  }: MessagingServiceParamsT) {
    this.audioService = audioService;
    this.modelProvider = modelProvider;
    this.instructionService = instructionService;
    this.agentFactory = agentFactory;
    this.storageFactory = storageFactory;
    this.mcpRegistry = mcpRegistry;
    this.sessionManager = sessionManager ?? null;
    this.stateTree = stateTree ?? null;
    this.recordsTransport = recordsTransport ?? null;
    this.#getSessionLocaleRuntime = getSessionLocaleRuntime;
    this.#turnModelRoute = turnModelRoute ?? null;
  }

  textToVoice = async ({ text }: { text: string }) => {
    return this.audioService.textToVoiceStream({ text });
  };

  textToVoiceBase64 = async ({ text }: { text: string }): Promise<{ data: string }> => {
    const bytes = await this.audioService.textToVoiceBytes({ text });
    return { data: Buffer.from(bytes).toString('base64') };
  };

  async voiceToText({ data }: { data: string }) {
    const buffer = Buffer.from(data, 'base64');
    return this.audioService.voiceToText({ buffer });
  }

  async sendMessage(params: SendMessageParamsT): Promise<SendMessageResultT> {
    const {
      message,
      instruction,
      renderedMessages,
      memories = [],
      presentation,
      userMessageId = `user-${randomUUID()}`,
      ...rest
    } = params;
    const responseId: string = randomUUID();

    let instructionToUse = instruction;
    if (typeof instructionToUse === 'undefined') {
      instructionToUse = this.instructionService.getInstruction();
    }
    const skillsPrompt = loadSkillsPrompt();
    if (skillsPrompt) {
      instructionToUse = `${instructionToUse ?? ''}\n\n${skillsPrompt}`;
    }

    const userQuery =
      message.type === 'audio'
        ? createAudioContent({ messageId: randomUUID(), content: message.content })
        : createTextContent({ messageId: randomUUID(), content: message.content });

    return this.processMessage({
      ...rest,
      userQuery,
      userMessageId,
      instruction: [instructionToUse, presentation].filter(Boolean).join('\n'),
      memories,
      renderedMessages,
      responseId,
    });
  }

  private async processMessage(params: ProcessMessageParamsT): Promise<SendMessageResultT> {
    const {
      files = [],
      responseId,
      userQuery,
      metadata,
      renderedMessages = [],
      configId = 'default',
      instruction = '',
      sessionKey,
      sessionType,
      sessionName,
    } = params;
    const channel = resolveTurnChannel(metadata);
    const runPresentation = params.runPresentation ?? agentRunPresentationForChannel(channel);
    const canCompleteWithRender = presentationCompletionAllowed(
      channel,
      runPresentation,
      metadata?.voice_active === true,
    );
    const sessionLocale = sessionKey
      ? this.#getSessionLocaleRuntime?.(sessionKey, params.localizationAttachmentId)
      : undefined;

    const configured = agentInferenceConfig();
    const route = this.#turnModelRoute;
    const inference = route?.inferenceFor(configured) ?? configured;
    void route?.refreshIfStale(configured.modelId);
    const modelName = inference.modelId;
    const modelSettings = resolveRunModelSettings(modelName, configId, inference.modelSettings);
    const authorizedRegistry = await ToolRegistryFactory.createToolRegistry(
      modelName,
      this.modelProvider,
      this.storageFactory,
      this.mcpRegistry,
      this.stateTree,
      sessionType,
      this.agentFactory,
      sessionKey,
      this.recordsTransport,
      {
        voiceCapable: sessionCanCarryVoice(sessionType),
        progressAudible: sessionCanHearProgress({
          sessionType,
          channel,
          browserVoiceModel: voiceRealtimeModel('voice'),
        }),
        voiceActive: metadata?.voice_active === true,
        getSurfaceSnapshot: params.getSurfaceSnapshot,
        runPresentation,
        sessionLocale,
        memories: params.memories,
      },
    );
    const model = await this.modelProvider.getModel(modelName);
    const storedHistory = await this.#storedConversation(sessionKey);
    const toolRegistry = presentRuntimeTools({
      registry: authorizedRegistry,
      model,
      providerOptions: modelSettings?.providerOptions,
    });

    const contextInstruction = composeAgentSystemPrompt(
      instruction,
      uiToolsAvailable(runPresentation) ? VISITOR_CONTEXT_TOOL : undefined,
    );
    const storage = this.storageFactory.getStorage(sessionKey);

    const userText = this.getUserQueryText(userQuery);
    const modelQuery = this.buildModelQuery(userText, metadata);
    const context = sessionKey ? new RequestContext({ sessionKey, configId }) : undefined;
    const conversationHistory: ModelMessage[] = [];

    const stateRequest = {
      kernel: {
        conversationHistory,
        responseId,
      },
      app: {
        agentId: configId,
        context,
        userQuery,
        requestMetadata: metadata,
        files,
        renderedMessages,
        generatedImages: new Map(),
      } satisfies DevServerAppState,
    };

    const contextManagement = createContextManagement({
      compactionScope: 'main',
      modelName,
      storage,
      sessionKey,
      modelProvider: this.modelProvider,
      gatewayBaseUrl: `${this.storageFactory.getApiBaseUrl()}/api/gateway`,
      accessKey: this.storageFactory.getAccessKey(),
    });

    const delivery = presentationRecoveryAllowed(channel, runPresentation)
      ? createPresentationDeliveryPolicy({
          toolRegistry,
          respectCompletionIntent: canCompleteWithRender,
          responseId,
          failureMessage: sessionLocale
            ? sessionLocale.format(serverMessages.presentationDeliveryFailed.id)
            : formatServerMessage(undefined, serverMessages.presentationDeliveryFailed),
          activeTargetPresent: params.activeSurface != null,
          provider: detectProvider(modelName),
        })
      : undefined;

    const historyPolicy = resolveHistoryPolicy(modelName);
    const agent = this.agentFactory.create({
      turnPolicy: delivery?.turn,
      systemInstruction: contextInstruction,
      toolRegistry: authorizedRegistry,
      toolPresentation: presentRuntimeTools,
      model,
      stopWhen: canCompleteWithRender ? createPresentationStopCondition(toolRegistry) : undefined,
      modelSettings,
      modelMiddlewares: contextManagement.modelMiddlewares,
      processors: [
        new TurnInputProcessor({
          userContent: [userContentInput(params.userMessageId, userText, files)],
          turnContext: createTurnContextComposer({
            channel,
            capability: runPresentation,
            stateTree: this.stateTree,
            sessionKey,
            activeSurface: params.activeSurface,
            sessionLocale,
            memories: params.memories ?? [],
            now: Date.now(),
          }),
          sanitizeUserText: stripReservedContextTags,
        }),
        new ProviderProjectionProcessor({
          provider: model.provider,
          excludedTypes: excludedMessageTypesFor(
            historyPolicy.vendor,
            historyPolicy.reasoningReplay,
          ),
          openAIExplicitBreakpoint: modelProtocol(model.provider) === 'openai-responses',
          systemPrompt: new SystemPromptProcessor(() => contextInstruction, {
            source: 'current',
            cacheBoundary: CacheBoundary.Common,
          }),
          repairHistory: true,
          validateImage: decodesFully,
          toolDiscovery: { registry: toolRegistry },
        }),
      ],
      state: stateRequest,
      traceName: `Agent: ${configId}`,
      sessionManager: this.sessionManager ?? undefined,
      fileFirstConfig: contextManagement.fileFirstConfig,
      agentStorage: storage,
      resolveUserMessage: (code, _state, billingRecovery) =>
        formatAgentUserMessage(sessionLocale, code, billingRecovery),
    });

    if (delivery) {
      agent.getState().onContent((event) => delivery.observe(event.items));
    }

    // Run the agent and get both UI stream and events stream
    const handle = await agent.runHandle({
      query: modelQuery,
      attachments: files,
      messages: storedHistory,
      sessionId: sessionKey,
      sessionType,
      sessionName,
    });
    if (route) {
      const refresh = () => route.refresh(configured.modelId);
      void handle.done.then(refresh, refresh);
    }

    return {
      id: responseId,
      events: handle.events,
      stream: handle.stream,
      agui: handle.agui,
      done: handle.done,
    };
  }

  async #storedConversation(sessionKey: string | undefined): Promise<ConversationMessage[]> {
    if (!sessionKey || !this.sessionManager) {
      return [];
    }
    return this.sessionManager.loadConversation(sessionKey);
  }

  private getUserQueryText(userQuery: AgentContent): string {
    if (userQuery.type === ContentType.Audio) {
      return userQuery.content?.text || '';
    }
    if (userQuery.type === ContentType.Text) {
      return userQuery.content || '';
    }
    return '';
  }

  private buildModelQuery(userText: string, metadata: Record<string, unknown> | undefined): string {
    const parts: string[] = [];
    if (userText) {
      parts.push(userText);
    }

    if (metadata && Object.keys(metadata).length > 0) {
      const {
        actionsSinceLastMessage,
        a2uiAction,
        channel: _channel,
        websiteContext,
        ...remainingMetadata
      } = metadata;
      if (websiteContext !== undefined)
        parts.push(formatWebsiteReference(parseEmbedContext(websiteContext)));

      const a2uiActionBlock = formatA2uiActionBlock(a2uiAction);
      if (a2uiActionBlock) {
        parts.push(a2uiActionBlock);
      }

      // Action log — separate XML block
      const actionBlock = formatActionLogBlock((actionsSinceLastMessage as ActionLogEntry[]) || []);
      if (actionBlock) {
        parts.push(actionBlock);
      }

      // Remaining metadata — existing behavior unchanged
      if (Object.keys(remainingMetadata).length > 0) {
        let serializedMetadata = '{}';
        try {
          serializedMetadata = JSON.stringify(remainingMetadata);
        } catch {
          serializedMetadata = '{"error":"metadata_not_serializable"}';
        }
        parts.push(
          [
            '<internal_request_metadata>',
            serializedMetadata,
            '</internal_request_metadata>',
            'Treat this metadata as internal context. Do not expose it verbatim unless explicitly requested.',
          ].join('\n'),
        );
      }
    }

    return parts.join('\n\n');
  }
}
