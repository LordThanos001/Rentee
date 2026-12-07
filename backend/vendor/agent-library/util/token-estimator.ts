/**
 * Pluggable token estimation for ContextBudgetGuardMiddleware.
 *
 * The `TokenEstimator` interface decouples the budget guard from a specific
 * estimation strategy. Built-in implementations:
 *
 * - `HeuristicTokenEstimator` — fast, zero-latency, approximate (chars ÷ ratio)
 * - `AnthropicCountTokensEstimator` — exact, uses Anthropic's count_tokens API
 *
 * Custom estimators can be passed to ContextBudgetGuardMiddleware.
 *
 * @see ContextBudgetGuardMiddleware
 * @see AnthropicCountTokensEstimator
 */

import type { LanguageModelV3CallOptions } from '@ai-sdk/provider';
import { isRecord } from './type-guards.ts';
import type { CountPreparation, TokenCountExecution } from './prepared-token-count.ts';
import {
  estimateTokensDetailed,
  estimatePromptTokensDetailed,
  type TokenEstimationResult,
} from './token-estimation.ts';

export type { TokenEstimationResult };

// =============================================================================
// Interface
// =============================================================================

export interface TokenEstimator {
  /** Promises shared deadline, allowance and owner-cancellation handling; consumers must not wrap twice. */
  readonly managesTokenCountExecution?: true;
  readonly preparedCounter?: {
    prepareCount(
      opts: LanguageModelV3CallOptions,
      modelId: string | undefined,
      provider: string | undefined,
    ): Promise<CountPreparation>;
    estimateFallback(
      opts: LanguageModelV3CallOptions,
      modelId: string | undefined,
      provider: string | undefined,
    ): Promise<TokenEstimationResult>;
  };
  estimate(
    opts: LanguageModelV3CallOptions,
    modelId: string | undefined,
    provider: string | undefined,
    failureScope?: object,
    execution?: TokenCountExecution,
  ): Promise<TokenEstimationResult>;
}

// =============================================================================
// HeuristicTokenEstimator
// =============================================================================

/**
 * Async wrapper around the existing char-per-token heuristic.
 * Zero latency, no external calls, conservative overestimate.
 */
export class HeuristicTokenEstimator implements TokenEstimator {
  async estimate(
    opts: LanguageModelV3CallOptions,
    modelId: string | undefined,
    _provider: string | undefined,
  ): Promise<TokenEstimationResult> {
    const result = estimatePromptTokensDetailed(opts.prompt, modelId);
    const loaded = new Set<string>();
    for (const message of opts.prompt) {
      if (message.role === 'system') continue;
      for (const part of message.content) {
        if (part.type === 'tool-call') loaded.add(part.toolName);
        if (part.type !== 'tool-result') continue;
        if (part.output.type === 'content') {
          for (const value of part.output.value) {
            const ref = value.providerOptions?.anthropic;
            if (ref?.type === 'tool-reference' && typeof ref.toolName === 'string')
              loaded.add(ref.toolName);
          }
        }
        if (
          part.toolName === 'tool_search' &&
          part.output.type === 'json' &&
          Array.isArray(part.output.value)
        ) {
          for (const ref of part.output.value) {
            if (isRecord(ref) && typeof ref.toolName === 'string') loaded.add(ref.toolName);
          }
        }
      }
    }
    const { prompt: _prompt, abortSignal: _signal, ...settings } = opts;
    const deferred = settings.tools?.some(
      (tool) => tool.type === 'function' && tool.providerOptions?.anthropic?.deferLoading === true,
    );
    if (deferred)
      settings.tools = settings.tools?.filter(
        (tool) =>
          tool.type !== 'function' ||
          tool.providerOptions?.anthropic?.deferLoading !== true ||
          loaded.has(tool.name),
      );
    return {
      ...result,
      tokens: Math.ceil(
        (result.tokens + estimateTokensDetailed(settings, modelId).tokens) * (deferred ? 1.1 : 1),
      ),
      source: 'heuristic',
      fallbackReason: 'unsupported-endpoint',
    };
  }
}
