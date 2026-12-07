/**
 * API token estimator using Amazon Bedrock's CountTokens API.
 *
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/count-tokens.html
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
import {
  buildBedrockCountTokensParams,
  type BedrockCountTokensParams,
} from './bedrock-prompt-converter.ts';
import type { TokenEstimationResult } from './token-estimation.ts';

// =============================================================================
// Client interface (duck-typed)
// =============================================================================

/** Adapt `BedrockRuntimeClient.send(new CountTokensCommand(params), { abortSignal })`
 * to this count-only interface. A bare Runtime client has no countTokens method.
 */
export interface BedrockRuntimeCountTokensClient {
  countTokens(
    params: BedrockCountTokensParams,
    options?: { signal?: AbortSignal },
  ): Promise<{ inputTokens: number }>;
}

export type BedrockCountTokensEstimatorOptions = {
  client: BedrockRuntimeCountTokensClient;
  fallback?: TokenEstimator;
};

// =============================================================================
// BedrockCountTokensEstimator
// =============================================================================

export class BedrockCountTokensEstimator implements TokenEstimator {
  readonly #client: BedrockRuntimeCountTokensClient;
  readonly #fallback: TokenEstimator;
  constructor(options: BedrockCountTokensEstimatorOptions) {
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
    const resolved = isBedrockProvider(provider) ? modelId : undefined;
    const routeKey = `bedrock/CountTokens/${resolved ?? modelId}`;
    const common = {
      routeKey,
      estimator: 'bedrock-count-tokens',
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
    const params = buildBedrockCountTokensParams(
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
      source: 'api',
      cacheable: !hasMutableCountReferences(snapshot),
      execute: async (signal) => (await this.#client.countTokens(params, { signal })).inputTokens,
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
// Provider check (private)
// =============================================================================

function isBedrockProvider(provider: string | undefined): boolean {
  return provider?.startsWith('amazon-bedrock') === true;
}
