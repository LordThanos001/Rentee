import type { ModelMessage } from '@ai-sdk/provider-utils';
import type { TurnProcessor, TurnProcessorState } from '../../kernel/processors/types.ts';
import {
  type CacheBoundary,
  getCacheBoundary,
  setCacheBoundary,
} from '../../cache/metadata/cache-boundary.ts';

function isSystemMessage(msg: ModelMessage): msg is Extract<ModelMessage, { role: 'system' }> {
  return msg.role === 'system';
}

/**
 * Ensures the prompt has exactly one system message.
 * By default, preserves the first historical system message, falling back to the supplied prompt.
 * `source: 'current'` projects the supplied prompt without rewriting durable history; place it
 * after log-writing processors so their changes do not invalidate the projection.
 * `cacheBoundary` marks the system message as a durable cache prefix; a stored system message
 * with the same content but without that marker is replaced by a marked one.
 */
export class SystemPromptProcessor implements TurnProcessor {
  readonly projection: boolean;
  readonly #getDefaultSystemPrompt: () => string;
  readonly #cacheBoundary: CacheBoundary | undefined;

  constructor(
    getDefaultSystemPrompt: () => string,
    options: { source?: 'history' | 'current'; cacheBoundary?: CacheBoundary } = {},
  ) {
    this.#getDefaultSystemPrompt = getDefaultSystemPrompt;
    this.projection = options.source === 'current';
    this.#cacheBoundary = options.cacheBoundary;
  }

  async process(state: TurnProcessorState): Promise<ModelMessage[] | null> {
    const history = state.getConversationHistory();
    const firstSystem = history.find(isSystemMessage);

    const systemContent = this.projection
      ? this.#getDefaultSystemPrompt()
      : (firstSystem?.content ?? this.#getDefaultSystemPrompt());
    const systemMessage: Extract<ModelMessage, { role: 'system' }> = {
      role: 'system',
      content: systemContent,
    };
    if (this.#cacheBoundary) {
      setCacheBoundary(systemMessage, this.#cacheBoundary);
    }

    const withoutSystem = history.filter((m) => m.role !== 'system');
    const head = history[0];
    const alreadyClean =
      head != null &&
      isSystemMessage(head) &&
      head.content === systemMessage.content &&
      (this.#cacheBoundary === undefined || getCacheBoundary(head) === this.#cacheBoundary) &&
      history.slice(1).every((m) => m.role !== 'system');

    if (alreadyClean) {
      return null;
    }
    return [systemMessage, ...withoutSystem];
  }
}
