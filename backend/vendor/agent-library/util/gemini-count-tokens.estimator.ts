/**
 * API token estimator using Gemini's countTokens API.
 *
 * @see https://ai.google.dev/gemini-api/docs/tokens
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
import { buildGeminiCountTokensParams } from './gemini-prompt-converter.ts';
import type { TokenEstimationResult } from './token-estimation.ts';

// =============================================================================
// Client interface (duck-typed)
// =============================================================================

/**
 * Duck-typed interface for Gemini token counting.
 * Gemini SDKs scope countTokens to a model instance, so consumers
 * construct this adapter from their model object.
 *
 * @example
 * import { GoogleGenerativeAI } from '@google/generative-ai';
 * const genAI = new GoogleGenerativeAI(apiKey);
 * const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash' });
 * new GeminiCountTokensEstimator({
 *   client: { countTokens: (params) => model.countTokens(params) },
 * });
 */
export interface GeminiModelsClient {
  countTokens(
    params: {
      contents: unknown[];
      systemInstruction?: unknown;
      tools?: unknown[];
    },
    options?: { signal?: AbortSignal },
  ): Promise<{ totalTokens: number }>;
}

export type GeminiCountTokensEstimatorOptions = {
  client: GeminiModelsClient;
  fallback?: TokenEstimator;
};

// =============================================================================
// GeminiCountTokensEstimator
// =============================================================================

export class GeminiCountTokensEstimator implements TokenEstimator {
  readonly #client: GeminiModelsClient;
  readonly #fallback: TokenEstimator;
  constructor(options: GeminiCountTokensEstimatorOptions) {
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
    const resolved = isGeminiProvider(modelId, provider) ? modelId : undefined;
    const routeKey = `gemini/countTokens/${provider}/${resolved ?? modelId}`;
    const common = {
      routeKey,
      estimator: 'gemini-count-tokens',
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
    const params = buildGeminiCountTokensParams(
      snapshot.prompt,
      snapshot.tools,
      snapshot,
      modelId,
      provider,
    );
    if (!params) {
      return {
        ...common,
        kind: 'unavailable',
        identity: `unsupported:${randomUUID()}`,
        reason: 'unsupported-part',
      };
    }
    return {
      ...common,
      kind: 'api',
      identity: JSON.stringify([routeKey, provider, params]),
      source: 'api',
      cacheable: !hasMutableCountReferences(snapshot),
      execute: async (signal) => (await this.#client.countTokens(params, { signal })).totalTokens,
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
// Model ID resolution (private)
// =============================================================================

function isGeminiProvider(modelId: string | undefined, provider: string | undefined): boolean {
  if (!modelId || !provider) {
    return false;
  }

  // Google Vertex AI or Google AI
  if (provider.startsWith('google')) {
    return modelId.toLowerCase().includes('gemini');
  }

  return false;
}
