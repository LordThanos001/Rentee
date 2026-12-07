import type { ModelMessage } from '@ai-sdk/provider-utils';
import type { TurnProcessor, TurnProcessorState } from '../../kernel/processors/types.ts';
import { CacheBoundary, getCacheBoundary } from '../../cache/metadata/cache-boundary.ts';
import { projectToolDiscoveryHistory } from '../../tools/discovery/discovery-history.ts';
import type { IToolRegistry } from '../../tools/tool-registry.ts';
import { modelProtocol } from '../../util/model-protocol.ts';
import { HistoryDoctorProcessor } from './history-doctor.processor.ts';
import type { ImageValidator } from './undecodable-images.ts';
import { VendorCompatibilityProcessor } from './vendor-compatibility.processor.ts';

export interface ProviderProjectionOptions {
  /** The SDK provider id of the model (`model.provider`); history repair rules depend on it. */
  provider: string;
  /** Content part types the target model cannot accept, stripped from the view. */
  excludedTypes: string[];
  /** Marks the `CacheBoundary.Common` system message with OpenAI's explicit cache breakpoint. */
  openAIExplicitBreakpoint: boolean;
  /** Shapes the system messages of the view; its result is never written to history. */
  systemPrompt?: TurnProcessor;
  /** Runs `HistoryDoctorProcessor` last, on the projected view. */
  repairHistory: boolean;
  /** History repair's image check; see `HistoryDoctorOptions.validateImage`. */
  validateImage?: ImageValidator;
  /**
   * Projects native `tool_search` records for this provider's protocol against the run's
   * authorized registry. Set it whenever the run can replay discovery history.
   */
  toolDiscovery?: { registry: IToolRegistry };
}

/**
 * Shapes the conversation for one provider without rewriting durable history.
 *
 * Consecutive projections compose in `applyProcessors`, but a log-writing processor between them
 * discards the earlier one, so the provider-specific views that must see each other's output are
 * composed here, in order:
 *
 * 1. the native tool discovery records, when `toolDiscovery` is set;
 * 2. the optional system prompt processor;
 * 3. the explicit OpenAI prompt-cache breakpoint on the `CacheBoundary.Common` system message;
 * 4. the vendor-compatibility view (`excludedTypes`);
 * 5. history repair, when `repairHistory` is set.
 *
 * Place it last in the processor list.
 *
 * @example
 * new ProviderProjectionProcessor({
 *   provider: model.provider,
 *   excludedTypes: [],
 *   openAIExplicitBreakpoint: modelProtocol(model.provider) === 'openai-responses',
 *   systemPrompt: new SystemPromptProcessor(getPrompt, {
 *     source: 'current',
 *     cacheBoundary: CacheBoundary.Common,
 *   }),
 *   repairHistory: true,
 * });
 */
export class ProviderProjectionProcessor implements TurnProcessor {
  readonly projection = true;
  readonly #options: ProviderProjectionOptions;

  constructor(options: ProviderProjectionOptions) {
    this.#options = options;
  }

  async process(state: TurnProcessorState): Promise<ModelMessage[]> {
    let history = state.getConversationHistory();
    const view: TurnProcessorState = {
      getConversationHistory: () => history,
      setConversationHistory: (messages) => {
        history = messages;
      },
      hasTurnInputInjected: () => state.hasTurnInputInjected(),
      markTurnInputInjected: () => state.markTurnInputInjected(),
      getUserQueryText: () => state.getUserQueryText(),
      getLastUsage: () => state.getLastUsage(),
      getAttachments: () => state.getAttachments(),
    };
    if (this.#options.toolDiscovery) {
      history = projectToolDiscoveryHistory(
        history,
        modelProtocol(this.#options.provider),
        this.#options.toolDiscovery.registry,
      );
    }
    if (this.#options.systemPrompt) {
      history = (await this.#options.systemPrompt.process(view)) ?? history;
    }
    if (this.#options.openAIExplicitBreakpoint) {
      history = history.map(withExplicitBreakpoint);
    }
    history =
      (await new VendorCompatibilityProcessor(this.#options.excludedTypes).process(view)) ??
      history;
    if (!this.#options.repairHistory) {
      return history;
    }
    const doctor = new HistoryDoctorProcessor(this.#options.provider, {
      validateImage: this.#options.validateImage,
    });
    return (await doctor.process(view)) ?? history;
  }
}

function withExplicitBreakpoint(message: ModelMessage): ModelMessage {
  if (message.role !== 'system' || getCacheBoundary(message) !== CacheBoundary.Common) {
    return message;
  }
  return {
    ...message,
    providerOptions: {
      ...message.providerOptions,
      openai: {
        ...message.providerOptions?.openai,
        promptCacheBreakpoint: { mode: 'explicit' },
      },
    },
  };
}
