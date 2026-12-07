/**
 * Provider-aware token estimator selection for deployed agents.
 *
 * Count-tokens APIs use the configured gateway and shared provider clients.
 * Count failures use a labelled heuristic fallback. Unsupported model families
 * use local whole-request estimation through the same shared execution owner.
 */
import { MemoizedTokenEstimator } from '../../../vendor/agent-library/util/memoized-token-estimator.ts';
import {
  countRetryAfterMs,
  TokenCountTransportError,
} from '../../../vendor/agent-library/util/count-tokens-request.ts';
import { isRecord } from '../../util/type-guards.ts';
import { detectProvider } from '../agent/model-provider.service.ts';
import {
  AnthropicCountTokensEstimator,
  type AnthropicMessagesClient,
} from '../../../vendor/agent-library/util/anthropic-count-tokens.estimator.ts';
import {
  GeminiCountTokensEstimator,
  type GeminiModelsClient,
} from '../../../vendor/agent-library/util/gemini-count-tokens.estimator.ts';
import {
  OpenAICountTokensEstimator,
  type OpenAIResponsesClient,
} from '../../../vendor/agent-library/util/openai-count-tokens.estimator.ts';
import {
  HeuristicTokenEstimator,
  type TokenEstimator,
} from '../../../vendor/agent-library/util/token-estimator.ts';

export type TokenEstimatorConfig = {
  /** Gateway base URL including the /api/gateway prefix. */
  gatewayBaseUrl: string;
  accessKey: string;
  /** Injectable for tests. Defaults to global fetch. */
  fetchFn?: typeof fetch;
};

async function postJson(
  fetchFn: typeof fetch,
  url: string,
  accessKey: string,
  body: unknown,
  countField: 'input_tokens' | 'totalTokens',
  signal?: AbortSignal,
  extraHeaders?: Record<string, string>,
): Promise<number> {
  const response = await fetchFn(url, {
    method: 'POST',
    signal,
    headers: {
      ...extraHeaders,
      'content-type': 'application/json',
      'X-Access-Key': accessKey,
    },
    body: JSON.stringify(body),
  });
  const requestId =
    response.headers.get('request-id') ?? response.headers.get('x-request-id') ?? undefined;
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    if (response.ok) {
      throw new TokenCountTransportError({
        status: response.status,
        errorType: 'invalid_response',
        requestId,
      });
    }
  }
  if (!response.ok) {
    let errorType: string | undefined;
    if (isRecord(value) && isRecord(value.error) && typeof value.error.type === 'string') {
      if (/^[a-z][a-z0-9_]{0,63}$/.test(value.error.type)) {
        errorType = value.error.type;
      }
    }
    throw new TokenCountTransportError({
      status: response.status,
      errorType,
      requestId,
      retryAfterMs: countRetryAfterMs(response.headers.get('retry-after')),
    });
  }
  if (
    !isRecord(value) ||
    typeof value[countField] !== 'number' ||
    !Number.isSafeInteger(value[countField]) ||
    value[countField] <= 0
  ) {
    throw new TokenCountTransportError({
      status: response.status,
      errorType: 'invalid_response',
      requestId,
    });
  }
  return value[countField];
}

export function anthropicClient(
  gatewayBaseUrl: string,
  accessKey: string,
  fetchFn: typeof fetch = fetch,
): AnthropicMessagesClient {
  return {
    countTokens: async (params, request) => {
      const count = await postJson(
        fetchFn,
        `${gatewayBaseUrl}/anthropic/v1/messages/count_tokens`,
        accessKey,
        params,
        'input_tokens',
        request?.signal,
        request?.headers,
      );
      return { input_tokens: count };
    },
  };
}

export function geminiClient(
  gatewayBaseUrl: string,
  accessKey: string,
  modelName: string,
  fetchFn: typeof fetch = fetch,
): GeminiModelsClient {
  return {
    countTokens: async (params, request) => {
      const count = await postJson(
        fetchFn,
        `${gatewayBaseUrl}/google-vertex/v1/publishers/google/models/${modelName}:countTokens`,
        accessKey,
        params,
        'totalTokens',
        request?.signal,
      );
      return { totalTokens: count };
    },
  };
}

export function openaiClient(
  gatewayBaseUrl: string,
  accessKey: string,
  fetchFn: typeof fetch = fetch,
): OpenAIResponsesClient {
  return {
    inputTokens: {
      count: async (params, request) => {
        const count = await postJson(
          fetchFn,
          `${gatewayBaseUrl}/openai/v1/responses/input_tokens`,
          accessKey,
          params,
          'input_tokens',
          request?.signal,
        );
        return { input_tokens: count };
      },
    },
  };
}

/**
 * detectProvider defaults unknown names to 'openai' — only genuinely OpenAI
 * models get the count estimator; everything else stays heuristic.
 */
function isOpenAiCountable(modelName: string): boolean {
  return modelName.startsWith('gpt') || modelName.startsWith('o3') || modelName.startsWith('o4');
}

/**
 * Bedrock-hosted Claude (`global.anthropic.*`) counts via Anthropic's
 * count_tokens endpoint, not Bedrock's CountTokens: Bedrock rejects some
 * Claude models ("The provided model doesn't support counting tokens", e.g.
 * claude-sonnet-5), while Anthropic's endpoint covers every Claude model with
 * the same tokenizer. The estimator maps `global.anthropic.*` ids to clean
 * Anthropic ids itself — same approach as the builder's shared estimator.
 */
function createUncachedTokenEstimator(
  modelName: string,
  config: TokenEstimatorConfig,
): TokenEstimator {
  const { gatewayBaseUrl, accessKey } = config;
  const fetchFn = config.fetchFn ?? fetch;

  try {
    switch (detectProvider(modelName)) {
      case 'anthropic':
      case 'amazon-bedrock':
        return new AnthropicCountTokensEstimator({
          client: anthropicClient(gatewayBaseUrl, accessKey, fetchFn),
        });
      case 'google-vertex':
        return new GeminiCountTokensEstimator({
          client: geminiClient(gatewayBaseUrl, accessKey, modelName, fetchFn),
        });
      case 'amazon-bedrock-mantle':
        return new OpenAICountTokensEstimator({
          client: openaiClient(gatewayBaseUrl, accessKey, fetchFn),
          modelMappings: { 'bedrock-mantle.responses/openai.gpt-6-luna': null },
        });
      case 'openai':
        if (isOpenAiCountable(modelName)) {
          return new OpenAICountTokensEstimator({
            client: openaiClient(gatewayBaseUrl, accessKey, fetchFn),
          });
        }
        return new HeuristicTokenEstimator();
      default:
        return new HeuristicTokenEstimator();
    }
  } catch (error) {
    console.warn('[createTokenEstimator] falling back to heuristic:', error);
    return new HeuristicTokenEstimator();
  }
}

export function createTokenEstimator(
  modelName: string,
  config: TokenEstimatorConfig,
): TokenEstimator {
  return new MemoizedTokenEstimator(createUncachedTokenEstimator(modelName, config));
}
