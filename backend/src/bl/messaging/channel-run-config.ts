import { presentRuntimeTools } from './tool-discovery-policy.ts';
import type { AgentConfig } from '../agent/agent-library.ts';
import type { ModelProvider } from '../agent/interfaces.ts';
import type { AgentStorageFactoryService } from '../../services/agent-storage-factory.service.ts';
import { createContextManagement } from './context-management.config.ts';
import { agentRunPresentationForChannel } from './agent-run-presentation.ts';
import type { SessionLocaleRuntime } from './session-locale-runtime.ts';
import { createTurnContextComposer, stripReservedContextTags } from './turn-context.ts';
import { decodesFully } from '../tools/impl/file-decode.ts';

export type ChannelRunConfigBuilder = NonNullable<AgentConfig['buildRunConfig']>;

export interface ChannelRunConfigDeps {
  storageFactory: AgentStorageFactoryService;
  modelId: string;
  modelProvider: ModelProvider;
  gatewayBaseUrl: string;
  sessionLocaleRuntime: (sessionKey: string | undefined) => SessionLocaleRuntime | undefined;
}

/**
 * Builds the per-run configuration for runs that go through the agent instance
 * (channels, triggers, schedules): context management with compaction, the
 * session's storage, and the persisted turn context. The turn context carries
 * the situation, the sender line and the session locale; these runs have no
 * live screen and no voice, so they carry neither screen state nor voice
 * evidence. Visitor text is stripped of reserved context tags before it reaches
 * the model.
 */
export function createChannelRunConfig(deps: ChannelRunConfigDeps): ChannelRunConfigBuilder {
  const { storageFactory, modelId, modelProvider, gatewayBaseUrl } = deps;
  return (ctx) => {
    const storage = storageFactory.getStorage(ctx.sessionId);
    const contextManagement = createContextManagement({
      compactionScope: 'main',
      modelName: ctx.modelName ?? modelId,
      storage,
      sessionKey: ctx.sessionId,
      modelProvider,
      gatewayBaseUrl,
      accessKey: storageFactory.getAccessKey(),
    });
    return {
      toolPresentation: presentRuntimeTools,
      modelMiddlewares: contextManagement.modelMiddlewares,
      fileFirstConfig: contextManagement.fileFirstConfig,
      agentStorage: storage,
      turnInput: {
        turnContext: createTurnContextComposer({
          channel: undefined,
          capability: agentRunPresentationForChannel(undefined),
          stateTree: null,
          sessionKey: ctx.sessionId,
          sessionLocale: deps.sessionLocaleRuntime(ctx.sessionId),
          memories: [],
          now: Date.now(),
        }),
        sanitizeUserText: stripReservedContextTags,
      },
      channelContextPlacement: 'turnContext',
      validateImage: decodesFully,
    };
  };
}
