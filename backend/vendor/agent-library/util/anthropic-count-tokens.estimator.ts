/**
 * API token estimator using Anthropic's count_tokens API.
 *
 * @see https://platform.claude.com/docs/en/build-with-claude/token-counting
 */

import type { LanguageModelV3CallOptions } from '@ai-sdk/provider';
import { randomUUID } from 'node:crypto';
import { executePreparedCount } from './count-tokens-request.ts';
import {
  snapshotTokenCountOptions,
  hasMutableCountReferences,
  type CountPreparation,
  type TokenCountExecution,
} from './prepared-token-count.ts';
import { HeuristicTokenEstimator, type TokenEstimator } from './token-estimator.ts';
import { buildCountTokensParams } from './anthropic-prompt-converter.ts';
import type { TokenEstimationResult } from './token-estimation.ts';

// =============================================================================
// Client interface (duck-typed)
// =============================================================================

/**
 * Duck-typed interface matching @anthropic-ai/sdk's `client.messages`.
 * Accepts the real SDK client.messages without agent-library importing the package.
 *
 * @example
 * import Anthropic from '@anthropic-ai/sdk';
 * const client = new Anthropic({ apiKey }).messages;
 */
export interface AnthropicMessagesClient {
  countTokens(
    params: {
      model: string;
      messages: Array<{ role: 'user' | 'assistant'; content: unknown }>;
      system?: string | Array<{ type: 'text'; text: string }>;
      tools?: unknown[];
      thinking?: unknown;
    },
    options?: { signal?: AbortSignal; headers?: Record<string, string> },
  ): Promise<{ input_tokens: number }>;
}

export type AnthropicCountTokensEstimatorOptions = {
  /** Pass `new Anthropic({ apiKey }).messages` from @anthropic-ai/sdk */
  client: AnthropicMessagesClient;
  /** Fallback estimator when the API call fails. Defaults to HeuristicTokenEstimator. */
  fallback?: TokenEstimator;
};

// =============================================================================
// AnthropicCountTokensEstimator
// =============================================================================

/** API counts for supported payloads; unsupported parts and failures are explicit fallbacks.
 * Wrap in MemoizedTokenEstimator to share scalar results across request guards.
 */
export class AnthropicCountTokensEstimator implements TokenEstimator {
  readonly #client: AnthropicMessagesClient;
  readonly #fallback: TokenEstimator;
  constructor(options: AnthropicCountTokensEstimatorOptions) {
    this.#client = options.client;
    this.#fallback = options.fallback ?? new HeuristicTokenEstimator();
  }
  readonly preparedCounter = {
    prepareCount: (
      opts: LanguageModelV3CallOptions,
      modelId: string | undefined,
      provider: string | undefined,
    ) => this.prepareCount(opts, modelId, provider),
    estimateFallback: (
      opts: LanguageModelV3CallOptions,
      modelId: string | undefined,
      provider: string | undefined,
    ) => this.#fallback.estimate(opts, modelId, provider),
  };

  async prepareCount(
    opts: LanguageModelV3CallOptions,
    modelId: string | undefined,
    provider: string | undefined,
  ): Promise<CountPreparation> {
    const snapshot = snapshotTokenCountOptions(opts);
    const resolved = resolveAnthropicModelId(modelId, provider);
    const routeKey = `anthropic/count_tokens/${resolved ?? modelId}`;
    const common = {
      routeKey,
      estimator: 'anthropic-count-tokens',
      fallback: () => this.#fallback.estimate(snapshot, modelId, provider),
    };
    if (!resolved) {
      return {
        ...common,
        kind: 'unavailable',
        identity: `unsupported:${randomUUID()}`,
        reason: 'unsupported-model',
      };
    }
    if (snapshot.providerOptions?.anthropic?.mcpServers !== undefined) {
      return {
        ...common,
        kind: 'unavailable',
        identity: `unsupported:${randomUUID()}`,
        reason: 'unsupported-part',
      };
    }
    const params = buildCountTokensParams(snapshot.prompt, snapshot.tools, resolved, snapshot);
    if (!params) {
      return {
        ...common,
        kind: 'unavailable',
        identity: `unsupported:${randomUUID()}`,
        reason: 'unsupported-part',
      };
    }
    const configuredBeta = snapshot.providerOptions?.anthropic?.anthropicBeta;
    const beta =
      Array.isArray(configuredBeta) && configuredBeta.every((value) => typeof value === 'string')
        ? configuredBeta.join(',')
        : undefined;
    return {
      ...common,
      kind: 'api',
      identity: JSON.stringify([routeKey, provider, params, beta]),
      source: provider?.startsWith('anthropic') ? 'api' : 'api-surrogate',
      cacheable: !hasMutableCountReferences(snapshot),
      execute: async (signal) =>
        (
          await this.#client.countTokens(params, {
            signal,
            ...(beta ? { headers: { 'anthropic-beta': beta } } : {}),
          })
        ).input_tokens,
    };
  }

  async estimate(
    opts: LanguageModelV3CallOptions,
    modelId: string | undefined,
    provider: string | undefined,
    _failureScope?: object,
    execution?: TokenCountExecution,
  ): Promise<TokenEstimationResult> {
    opts.abortSignal?.throwIfAborted();
    const prepared = await this.prepareCount(opts, modelId, provider);
    return executePreparedCount(prepared, opts.abortSignal, execution);
  }
}

// =============================================================================
// Model ID normalization (private)
// =============================================================================

/**
 * Maps an AI SDK provider + modelId pair to a clean Anthropic model ID.
 * Returns undefined for non-Anthropic models (triggers heuristic fallback).
 */
function resolveAnthropicModelId(
  modelId: string | undefined,
  provider: string | undefined,
): string | undefined {
  if (!modelId || !provider) {
    return undefined;
  }

  // Direct Anthropic: modelId is already the clean model name
  if (provider.startsWith('anthropic') || provider === 'vertex.anthropic.messages') {
    return modelId;
  }

  // Amazon Bedrock: e.g. 'global.anthropic.claude-sonnet-4-6' → 'claude-sonnet-4-6'
  // Also handles version suffix: 'anthropic.claude-3-5-sonnet-20241022-v2:0' → 'claude-3-5-sonnet-20241022-v2'
  if (provider.startsWith('amazon-bedrock') || provider === 'bedrock.anthropic.messages') {
    const last = modelId.split('.').at(-1);
    if (last?.toLowerCase().includes('claude')) {
      return last.split(':')[0]; // strip Bedrock version suffix (':0', ':1', etc.)
    }
    return undefined;
  }

  return undefined;
}
