/**
 * API token estimator using OpenAI's Responses API input_tokens endpoint.
 *
 * @see https://platform.openai.com/docs/guides/token-counting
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
import { buildOpenAIInputTokensParams } from './openai-prompt-converter.ts';
import type { TokenEstimationResult } from './token-estimation.ts';

// =============================================================================
// Client interface (duck-typed)
// =============================================================================

/**
 * Duck-typed interface matching OpenAI SDK's `client.responses`.
 *
 * @example
 * import OpenAI from 'openai';
 * const client = new OpenAI({ apiKey });
 * new OpenAICountTokensEstimator({ client: client.responses });
 */
export interface OpenAIResponsesClient {
  inputTokens: {
    count(
      params: {
        model: string;
        input: unknown[];
        tools?: unknown[];
      },
      options?: { signal?: AbortSignal },
    ): Promise<{ input_tokens: number }>;
  };
}

export type OpenAICountTokensEstimatorOptions = {
  /** Pass `new OpenAI({ apiKey }).responses` from the openai SDK */
  client: OpenAIResponsesClient;
  /** Fallback estimator when the API call fails. Defaults to HeuristicTokenEstimator. */
  fallback?: TokenEstimator;
  /** Provider/model count mappings: a model ID selects a verified surrogate; null means no API. */
  modelMappings?: Readonly<Record<string, string | null>>;
};

// =============================================================================
// OpenAICountTokensEstimator
// =============================================================================

export class OpenAICountTokensEstimator implements TokenEstimator {
  readonly #client: OpenAIResponsesClient;
  readonly #fallback: TokenEstimator;
  readonly #modelMappings: Readonly<Record<string, string | null>>;
  constructor(options: OpenAICountTokensEstimatorOptions) {
    this.#client = options.client;
    this.#modelMappings = options.modelMappings ?? {};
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
    const mapped = this.#modelMappings[`${provider}/${modelId}`];
    const resolved = mapped ?? resolveOpenAIModelId(modelId, provider);
    const routeKey = `openai/input_tokens/${resolved ?? modelId}`;
    const common = {
      routeKey,
      estimator: 'openai-count-tokens',
      fallback: () => this.#fallback.estimate(snapshot, modelId, provider),
    };
    if (mapped === null || !resolved) {
      return {
        ...common,
        kind: 'unavailable',
        identity: `unsupported:${randomUUID()}`,
        reason: mapped === null ? 'unsupported-endpoint' : 'unsupported-model',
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
    const params = buildOpenAIInputTokensParams(
      snapshot.prompt,
      snapshot.tools,
      resolved,
      snapshot,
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
      source: mapped ? 'api-surrogate' : 'api',
      cacheable: !hasMutableCountReferences(snapshot),
      execute: async (signal) =>
        (await this.#client.inputTokens.count(params, { signal })).input_tokens,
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
 * Maps an AI SDK provider + modelId pair to an OpenAI model ID.
 * Returns undefined for non-OpenAI models (triggers heuristic fallback).
 */
function resolveOpenAIModelId(
  modelId: string | undefined,
  provider: string | undefined,
): string | undefined {
  if (!modelId || !provider) {
    return undefined;
  }

  // Direct OpenAI or OpenAI-compatible
  if (provider.startsWith('openai')) {
    return modelId;
  }

  return undefined;
}
