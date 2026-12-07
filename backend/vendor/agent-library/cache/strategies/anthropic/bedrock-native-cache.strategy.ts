import type { LanguageModelV3Message } from '@ai-sdk/provider';
import { ClaudeCacheStrategy } from './claude-cache.strategy.ts';
import { CacheBoundary, getCacheBoundary } from '../../metadata/cache-boundary.ts';

export class BedrockNativeCacheStrategy extends ClaudeCacheStrategy {
  readonly #messageTtl: '5m' | '1h';
  constructor(messageTtl: '5m' | '1h' = '5m') {
    super();
    this.#messageTtl = messageTtl;
  }
  canHandle(_modelId: string | undefined, provider: string | undefined): boolean {
    return provider === 'bedrock.anthropic.messages';
  }
  protected applyCacheControl(message: LanguageModelV3Message): void {
    const project = getCacheBoundary(message) === CacheBoundary.Project;
    const ttl = message.role === 'system' && !project ? '1h' : this.#messageTtl;
    message.providerOptions = {
      ...message.providerOptions,
      anthropic: {
        ...message.providerOptions?.anthropic,
        cacheControl: { type: 'ephemeral', ttl },
      },
    };
  }
}
