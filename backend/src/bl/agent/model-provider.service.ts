import { createOpenAI, type OpenAIProvider } from '@ai-sdk/openai';
import { createAnthropic, type AnthropicProvider } from '@ai-sdk/anthropic';
import {
  createBedrockAnthropic,
  type BedrockAnthropicProvider,
} from '@ai-sdk/amazon-bedrock/anthropic';
import { createBedrockMantle } from '@ai-sdk/amazon-bedrock/mantle';
import { createXai, type XaiProvider } from '@ai-sdk/xai';
import { createVertex, type GoogleVertexProvider } from '@ai-sdk/google-vertex';
import { createOpenRouter, type OpenRouterProvider } from '@openrouter/ai-sdk-provider';
import type { LanguageModelV3 } from '@ai-sdk/provider';
import { wrapLanguageModel } from 'ai';
import type { ModelProvider } from './interfaces';
import { getAnthropicBetaHeaders, reasoningOriginMiddleware } from './agent-library.ts';

export interface ModelProviderConfig {
  /** Gateway base URL (e.g., http://localhost:3000/gateway). When omitted, providers use their default endpoints with API keys from environment variables. */
  baseUrl?: string;
  /** Access key for gateway authentication. Required when baseUrl is set. */
  accessKey?: string;
}

/** The SDK provider a model name routes to. */
export type ProviderType =
  | 'openai'
  | 'anthropic'
  | 'amazon-bedrock'
  | 'amazon-bedrock-mantle'
  | 'xai'
  | 'google-vertex'
  | 'openrouter';

type BedrockMantleProvider = ReturnType<typeof createBedrockMantle>;

/**
 * Detects the provider type based on model name.
 */
export function detectProvider(modelName: string): ProviderType {
  // Bedrock model string format: region.vendor.model (e.g., global.anthropic.claude-sonnet-4-6)
  if (modelName.startsWith('global.anthropic.')) {
    return 'amazon-bedrock';
  }

  if (modelName.startsWith('openai.')) {
    return 'amazon-bedrock-mantle';
  }

  if (modelName.startsWith('claude')) {
    return 'anthropic';
  }

  if (modelName.startsWith('grok')) {
    return 'xai';
  }

  if (modelName.startsWith('gemini')) {
    return 'google-vertex';
  }

  if (modelName.startsWith('gpt') || modelName.startsWith('o1') || modelName.startsWith('o3')) {
    return 'openai';
  }

  if (modelName.includes('openrouter')) {
    return 'openrouter';
  }
  return 'openai';
}

/** The `anthropic-beta` header a Claude model needs; empty when it needs none. */
function anthropicBetaHeaders(modelName: string): Record<string, string> {
  const value = getAnthropicBetaHeaders(modelName);
  return value ? { 'anthropic-beta': value } : {};
}

/**
 * Service that provides AI SDK language models.
 *
 * Operates in two modes:
 * - **Gateway mode** (baseUrl provided): Routes requests through the platform gateway
 *   which handles provider authentication, rate limiting, and billing.
 * - **Direct mode** (no baseUrl): Connects to provider APIs directly using
 *   API keys from environment variables (OPENAI_API_KEY, ANTHROPIC_API_KEY, etc.)
 */
export class ModelProviderService implements ModelProvider {
  private config: ModelProviderConfig;
  private openaiProvider: OpenAIProvider | null = null;
  readonly #anthropicProviders = new Map<string, AnthropicProvider>();
  readonly #bedrockProviders = new Map<string, BedrockAnthropicProvider>();
  private bedrockMantleProvider: BedrockMantleProvider | null = null;
  private xaiProvider: XaiProvider | null = null;
  private vertexProvider: GoogleVertexProvider | null = null;
  private openrouterProvider: OpenRouterProvider | null = null;

  constructor(config: ModelProviderConfig = {}) {
    this.config = config;
  }

  private get gatewayHeaders(): Record<string, string> {
    return this.config.accessKey ? { 'X-Access-Key': this.config.accessKey } : {};
  }

  getOpenAIProvider(): OpenAIProvider {
    if (!this.openaiProvider) {
      this.openaiProvider = this.config.baseUrl
        ? createOpenAI({
            baseURL: `${this.config.baseUrl}/openai/v1`,
            apiKey: 'gateway',
            headers: this.gatewayHeaders,
          })
        : createOpenAI({});
    }
    return this.openaiProvider;
  }

  /**
   * The Anthropic provider for one Claude model, cached per model name because each model's
   * `anthropic-beta` header differs.
   */
  getAnthropicProvider(modelName: string): AnthropicProvider {
    let provider = this.#anthropicProviders.get(modelName);
    if (!provider) {
      provider = this.#createAnthropicProvider(anthropicBetaHeaders(modelName));
      this.#anthropicProviders.set(modelName, provider);
    }
    return provider;
  }

  #createAnthropicProvider(betaHeaders: Record<string, string>): AnthropicProvider {
    if (this.config.baseUrl) {
      return createAnthropic({
        baseURL: `${this.config.baseUrl}/anthropic/v1`,
        apiKey: 'gateway',
        headers: { ...this.gatewayHeaders, ...betaHeaders },
      });
    }
    return createAnthropic({ headers: betaHeaders });
  }

  /**
   * The Bedrock provider for one Claude model, speaking the Anthropic Messages API through
   * InvokeModel. Cached per model name because each model's `anthropic-beta` header differs.
   */
  getBedrockProvider(modelName: string): BedrockAnthropicProvider {
    let provider = this.#bedrockProviders.get(modelName);
    if (!provider) {
      provider = this.#createBedrockProvider(anthropicBetaHeaders(modelName));
      this.#bedrockProviders.set(modelName, provider);
    }
    return provider;
  }

  #createBedrockProvider(betaHeaders: Record<string, string>): BedrockAnthropicProvider {
    if (this.config.baseUrl) {
      return createBedrockAnthropic({
        baseURL: `${this.config.baseUrl}/amazon-bedrock`,
        region: 'us-east-1',
        apiKey: 'gateway',
        headers: { ...this.gatewayHeaders, ...betaHeaders },
      });
    }
    return createBedrockAnthropic({ headers: betaHeaders });
  }

  getBedrockMantleProvider(): BedrockMantleProvider {
    if (!this.bedrockMantleProvider) {
      this.bedrockMantleProvider = this.config.baseUrl
        ? createBedrockMantle({
            baseURL: `${this.config.baseUrl}/amazon-bedrock-mantle/openai/v1`,
            apiKey: 'gateway',
            headers: this.gatewayHeaders,
          })
        : createBedrockMantle({
            baseURL: `https://bedrock-mantle.${process.env.AWS_REGION ?? 'us-east-1'}.api.aws/openai/v1`,
            apiKey: process.env.AWS_BEDROCK_API_KEY ?? '',
          });
    }
    return this.bedrockMantleProvider;
  }

  getXaiProvider(): XaiProvider {
    if (!this.xaiProvider) {
      this.xaiProvider = this.config.baseUrl
        ? createXai({
            baseURL: `${this.config.baseUrl}/xai/v1`,
            apiKey: 'gateway',
            headers: this.gatewayHeaders,
          })
        : createXai({});
    }
    return this.xaiProvider;
  }

  getVertexProvider(): GoogleVertexProvider {
    if (!this.vertexProvider) {
      this.vertexProvider = this.config.baseUrl
        ? createVertex({
            baseURL: `${this.config.baseUrl}/google-vertex/v1/publishers/google`,
            apiKey: 'gateway',
            headers: this.gatewayHeaders,
          })
        : createVertex({});
    }
    return this.vertexProvider;
  }

  getOpenRouterProvider(): OpenRouterProvider {
    if (!this.openrouterProvider) {
      this.openrouterProvider = this.config.baseUrl
        ? createOpenRouter({
            baseURL: `${this.config.baseUrl}/openrouter/v1`,
            apiKey: 'gateway',
            headers: this.gatewayHeaders,
          })
        : createOpenRouter({});
    }
    return this.openrouterProvider;
  }

  /**
   * The model for `modelName`. Reasoning it returns is tagged with the model that produced it, and
   * only that model is sent it back: models cannot read each other's encrypted reasoning, so an
   * agent whose model changes keeps working.
   */
  async getModel(modelName: string): Promise<LanguageModelV3> {
    const model = this.#createModel(modelName);
    return wrapLanguageModel({
      model,
      middleware: reasoningOriginMiddleware(`${model.provider}:${model.modelId}`),
    });
  }

  #createModel(modelName: string): LanguageModelV3 {
    const provider = detectProvider(modelName);

    switch (provider) {
      case 'amazon-bedrock': {
        return this.getBedrockProvider(modelName)(modelName);
      }

      case 'amazon-bedrock-mantle': {
        return this.getBedrockMantleProvider().responses(modelName);
      }

      case 'anthropic': {
        return this.getAnthropicProvider(modelName)(modelName);
      }

      case 'xai': {
        return this.getXaiProvider().responses(modelName);
      }

      case 'google-vertex': {
        return this.getVertexProvider()(modelName);
      }

      case 'openrouter': {
        // Model name format: "openrouter:vendor/model" — strip prefix for provider
        const openrouterModelName = modelName.replace(/^openrouter:/, '');
        return this.getOpenRouterProvider()(openrouterModelName);
      }

      case 'openai':
      default: {
        return this.getOpenAIProvider()(modelName);
      }
    }
  }

  /**
   * Updates the model provider configuration.
   */
  updateConfig(config: Partial<ModelProviderConfig>): void {
    this.config = { ...this.config, ...config };
    // Invalidate cached providers since config changed
    this.openaiProvider = null;
    this.#anthropicProviders.clear();
    this.#bedrockProviders.clear();
    this.bedrockMantleProvider = null;
    this.xaiProvider = null;
    this.vertexProvider = null;
    this.openrouterProvider = null;
  }

  /**
   * Gets the current configuration (without exposing sensitive keys).
   */
  getConfig(): Omit<ModelProviderConfig, 'accessKey'> {
    return {
      baseUrl: this.config.baseUrl,
    };
  }
}
