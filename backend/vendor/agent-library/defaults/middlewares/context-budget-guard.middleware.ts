import { compactionSummaryRequest } from '../../kernel/middlewares/compaction-summary-request.ts';
import type { TokenCountObservation } from '../../util/prepared-token-count.ts';
import { createHash } from 'node:crypto';
import { CacheBoundary, getCacheBoundary } from '../../cache/metadata/cache-boundary.ts';
import type { LanguageModelMiddleware } from 'ai';
import type {
  KernelModelMiddleware,
  KernelModelMiddlewareContext,
} from '../../kernel/middlewares/types.ts';
import { getAgentLogger } from '../../types/logger.ts';
import { estimateTokensDetailed } from '../../util/token-estimation.ts';
import type { TokenEstimationResult } from '../../util/token-estimation.ts';
import {
  ensureTokenCountExecution,
  tokenRequestDigest,
} from '../../util/memoized-token-estimator.ts';
import type { TokenEstimator } from '../../util/token-estimator.ts';
import { combineAbortSignals } from '../../util/abortable.ts';

const logger = getAgentLogger();

type PreviousRequest = {
  prefixDigest: string;
  prefixBytes: number;
  model: string;
  system: string;
  catalog: string;
  settings: string;
};
// Model overrides wrap the chain again; each child's state retains only its own digests.
const previousRequests = new WeakMap<KernelModelMiddlewareContext['state'], PreviousRequest>();

export type CountedRequestObservation = {
  stage: 'post-chain-counted';
  responseId: string | null;
  model: string | null;
  provider: string | null;
  requestDigest: string;
  promptBytes: number;
  messageCount: number;
  toolCount: number;
  count: TokenEstimationResult;
  components?: {
    systemDigest: string;
    systemBytes: number;
    catalogDigest: string;
    catalogBytes: number;
    settingsDigest: string;
    settingsBytes: number;
    previousPrefixStable?: boolean;
    firstChangedSection?: 'model' | 'system' | 'catalog' | 'settings' | 'history';
    compaction: boolean;
    hostNotes: boolean;
  };
  prefix?: {
    commonDigest: string;
    commonBytes: number;
    projectBytes: number;
    catalogDigest: string;
    catalogBytes: number;
  };
};
export type ContextBudgetGuardOptions = {
  onTokenCount?: (observation: TokenCountObservation) => void;
  onCountedRequest?: (observation: CountedRequestObservation) => void;
  /**
   * Maximum estimated prompt tokens.
   * If the prompt exceeds this, the middleware throws an error containing
   * "too long" which triggers the existing escalation mechanism in the agent loop.
   * Escalation causes CompactionMiddleware to run more aggressively
   * on retry (tool-result truncation + collapse with a halved keep window).
   *
   * This guard does not truncate. Compaction owns recovery; Builder stops recoverably
   * when a bounded candidate cannot preserve the conversation within the allowance.
   */
  maxTokens: number;
  safetyMargin?: boolean;

  /**
   * Model name for model-specific token estimation ratio (e.g. 'claude-sonnet-4-6').
   * Only used when no `estimator` is set. Falls back to a conservative default if not set.
   */
  model?: string;

  /**
   * Custom token estimator. When set, takes precedence over the built-in heuristic.
   *
   * Use `AnthropicCountTokensEstimator` for exact counting via Anthropic's count_tokens API,
   * or provide any `TokenEstimator` implementation for a custom strategy.
   *
   * @example
   * import Anthropic from '@anthropic-ai/sdk';
   * import { AnthropicCountTokensEstimator } from '@agentplace/agent';
   *
   * new ContextBudgetGuardMiddleware({
   *   maxTokens: 200_000,
   *   estimator: new AnthropicCountTokensEstimator({
   *     client: new Anthropic({ apiKey }).messages,
   *   }),
   * })
   */
  estimator?: TokenEstimator;
};

/**
 * Simple budget guard that prevents oversized prompts from reaching the LLM API.
 *
 * Must be placed AFTER CompactionMiddleware (so tools are already
 * truncated) and AFTER CacheStrategyMiddleware (so cache points are set).
 *
 * Middleware order:
 *   1. CompactionMiddleware             — truncates tool results + collapses old messages
 *   2. CacheStrategyMiddleware          — places cache breakpoints
 *   3. ContextBudgetGuardMiddleware     — throws "too long" if still over budget ← this
 *
 * On throw, the agent loop catches the error, bumps escalation, and retries.
 * On retry, CompactionMiddleware runs with higher escalation
 * (more aggressive tool truncation + collapse with a halved keep window).
 */
export class ContextBudgetGuardMiddleware implements KernelModelMiddleware {
  private readonly maxTokens: number;
  readonly #safetyMargin: boolean;
  readonly #onTokenCount?: ContextBudgetGuardOptions['onTokenCount'];
  readonly #observe?: ContextBudgetGuardOptions['onCountedRequest'];
  private readonly model?: string;
  private readonly estimator?: TokenEstimator;

  constructor(options: ContextBudgetGuardOptions) {
    this.maxTokens = options.maxTokens;
    this.#onTokenCount = options.onTokenCount;
    this.#observe = options.onCountedRequest;
    this.#safetyMargin = options.safetyMargin ?? false;
    this.model = options.model;
    this.estimator = options.estimator ? ensureTokenCountExecution(options.estimator) : undefined;
  }

  create(ctx: KernelModelMiddlewareContext): LanguageModelMiddleware {
    const { maxTokens, model, estimator } = this;

    return {
      specificationVersion: 'v3',
      transformParams: async ({ params }) => {
        const abortSignal = combineAbortSignals(ctx.abortSignal, params.abortSignal);
        const opts = abortSignal === params.abortSignal ? params : { ...params, abortSignal };

        const summary = compactionSummaryRequest(opts);
        const countModel = summary?.modelId ?? ctx.state.getModelId() ?? undefined;
        const countProvider = summary?.provider ?? ctx.state.getProvider() ?? undefined;
        const countContext = {
          responseId: ctx.state.getResponseId(),
          stepIndex: ctx.state.getModelCallsCount(),
          model: countModel,
          provider: countProvider,
        };
        const result = estimator
          ? await estimator.estimate(
              opts,
              countModel,
              countProvider,
              ctx.state.getTokenCountScope(),
              {
                purpose: summary ? 'summary' : 'final',
                onObservation: (event) => this.#onTokenCount?.({ ...event, ...countContext }),
              },
            )
          : estimateTokensDetailed(opts.prompt, model);

        const { tokens: estimated, estimator: estimatorName, charsPerToken } = result;
        const margin = this.#safetyMargin ? Math.max(1_024, Math.ceil(estimated * 0.01)) : 0;
        const responseId = ctx.state.getResponseId?.();
        const appState = ctx.state.getApp<Record<string, unknown>>();
        const metadata = appState?.metadata as Record<string, unknown> | undefined;

        logger.info('[ContextBudgetGuard] Estimated prompt tokens', {
          estimatedTokens: estimated,
          safetyAllowance: margin,
          maxTokens,
          estimator: estimatorName,
          charsPerToken,
          countSource: result.source ?? 'heuristic',
          countRoute: result.countRoute,
          requestDigest: result.requestDigest,
          countLatencyMs: result.latencyMs,
          countReused: result.reused,
          fallbackReason: result.fallbackReason,
          model: ctx.state.getModelId() ?? model ?? 'unknown',
          messageCount: opts.prompt.length,
          withinBudget: estimated + margin <= maxTokens,
          responseId,
          configId: metadata?.configId,
        });

        if (estimated + margin > maxTokens) {
          const detail =
            charsPerToken != null ? `${estimatorName}@${charsPerToken}` : estimatorName;
          throw new Error(
            `Prompt too long: estimated ${estimated} tokens (${detail}) plus ${margin} safety allowance exceeds budget of ${maxTokens} tokens`,
          );
        }

        if (this.#observe && !summary) {
          try {
            const common = opts.prompt.find(
              (message) => getCacheBoundary(message) === CacheBoundary.Common,
            );
            const project = opts.prompt.find(
              (message) => getCacheBoundary(message) === CacheBoundary.Project,
            );
            const catalog = JSON.stringify(opts.tools ?? []);
            const commonText = common?.content;
            const digest = (value: string | Uint8Array) =>
              createHash('sha256').update(value).digest('hex');
            const system = JSON.stringify(
              opts.prompt.filter((message) => message.role === 'system'),
            );
            const { prompt: _prompt, tools: _tools, abortSignal: _abort, ...configuration } = opts;
            const settings = JSON.stringify(configuration);
            const promptPrefix = Buffer.from(JSON.stringify(opts.prompt).slice(0, -1));
            const identity = `${countContext.provider}/${countContext.model}`;
            const previous = previousRequests.get(ctx.state);
            const hashes = {
              system: digest(system),
              catalog: digest(catalog),
              settings: digest(settings),
            };
            const stable = previous
              ? promptPrefix.length >= previous.prefixBytes &&
                digest(promptPrefix.subarray(0, previous.prefixBytes)) === previous.prefixDigest
              : undefined;
            let changed: 'model' | 'system' | 'catalog' | 'settings' | 'history' | undefined;
            if (previous) {
              if (identity !== previous.model) changed = 'model';
              else if (hashes.system !== previous.system) changed = 'system';
              else if (hashes.catalog !== previous.catalog) changed = 'catalog';
              else if (hashes.settings !== previous.settings) changed = 'settings';
              else if (!stable) changed = 'history';
            }
            previousRequests.set(ctx.state, {
              ...hashes,
              model: identity,
              prefixDigest: digest(promptPrefix),
              prefixBytes: promptPrefix.length,
            });
            this.#observe({
              stage: 'post-chain-counted',
              responseId: responseId ?? null,
              model: ctx.state.getModelId() ?? null,
              provider: ctx.state.getProvider() ?? null,
              requestDigest: tokenRequestDigest(
                opts,
                ctx.state.getModelId() ?? undefined,
                ctx.state.getProvider() ?? undefined,
              ),
              promptBytes: Buffer.byteLength(JSON.stringify(opts.prompt)),
              messageCount: opts.prompt.length,
              toolCount: opts.tools?.length ?? 0,
              count: result,
              components: {
                systemDigest: hashes.system,
                systemBytes: Buffer.byteLength(system),
                catalogDigest: hashes.catalog,
                catalogBytes: Buffer.byteLength(catalog),
                settingsDigest: hashes.settings,
                settingsBytes: Buffer.byteLength(settings),
                previousPrefixStable: stable,
                firstChangedSection: changed,
                compaction: ctx.state.getCompactionOccurred(),
                hostNotes: opts.prompt.some(
                  (message) =>
                    message.role === 'tool' &&
                    message.content.some(
                      (part) =>
                        part.type === 'tool-result' &&
                        part.providerOptions?.agentplace?.annotationType === 'host-note',
                    ),
                ),
              },
              ...(typeof commonText === 'string'
                ? {
                    prefix: {
                      commonDigest: createHash('sha256').update(commonText).digest('hex'),
                      commonBytes: Buffer.byteLength(commonText),
                      projectBytes: Buffer.byteLength(
                        typeof project?.content === 'string' ? project.content : '',
                      ),
                      catalogDigest: createHash('sha256').update(catalog).digest('hex'),
                      catalogBytes: Buffer.byteLength(catalog),
                    },
                  }
                : {}),
            });
          } catch (error) {
            logger.warn('[ContextBudgetGuard] Request observation dropped', {
              error: String(error),
            });
          }
        }
        return opts;
      },
    };
  }
}
