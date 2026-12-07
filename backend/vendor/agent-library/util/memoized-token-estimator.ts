import { createHash } from 'node:crypto';
import type { LanguageModelV3CallOptions } from '@ai-sdk/provider';
import { executeLegacyCount, executePreparedCount } from './count-tokens-request.ts';
import { observeTokenCount } from './prepared-token-count.ts';
import type {
  CountPreparation,
  TokenCountExecution,
  TokenCountObservation,
} from './prepared-token-count.ts';
import {
  HeuristicTokenEstimator,
  type TokenEstimator,
  type TokenEstimationResult,
} from './token-estimator.ts';
import { TtlLruCache } from './ttl-lru-cache.ts';
import { abortable } from './abortable.ts';
import { TokenCountBudget } from './token-count-budget.ts';

/** Content identity includes settings and binary data; key order remains inference order. */
export function tokenRequestDigest(
  opts: LanguageModelV3CallOptions,
  modelId?: string,
  provider?: string,
): string {
  const { abortSignal: _signal, ...payload } = opts;
  return createHash('sha256')
    .update(
      JSON.stringify([modelId, provider, payload], (_key, value) =>
        value instanceof Uint8Array ? { bytes: Buffer.from(value).toString('base64') } : value,
      ),
    )
    .digest('hex');
}

const executionOwners = new WeakMap<TokenEstimator, MemoizedTokenEstimator>();

/** Share one execution owner for directly injected counters; routers and existing owners pass through. */
export function ensureTokenCountExecution(estimator: TokenEstimator): TokenEstimator {
  if (estimator.managesTokenCountExecution) {
    return estimator;
  }
  let owner = executionOwners.get(estimator);
  if (!owner) {
    owner = new MemoizedTokenEstimator(estimator);
    executionOwners.set(estimator, owner);
  }
  return owner;
}

type CountCooldown = {
  until: number | undefined;
  reason: string;
  route?: string;
  consecutiveTransientFailures: number;
  recoveryInFlight: boolean;
};

/** One ownership-scoped memo for successful counts; independent runs never share cancellation. */
export class MemoizedTokenEstimator implements TokenEstimator {
  readonly managesTokenCountExecution = true;
  readonly #inner: TokenEstimator;
  readonly #budgets = new WeakMap<object, TokenCountBudget>();
  readonly #preparationTimeouts = new WeakSet<object>();
  readonly #cache = new TtlLruCache<string, TokenEstimationResult>({
    maxEntries: 128,
    positiveTtlMs: 300_000,
  });
  readonly #failures = new WeakMap<object, TtlLruCache<string, TokenEstimationResult>>();
  readonly #preparedOutcomes = new WeakMap<object, Map<string, TokenEstimationResult>>();
  readonly #cooldowns = new TtlLruCache<string, CountCooldown>({ maxEntries: 128 });
  readonly #fallback = new HeuristicTokenEstimator();
  readonly #inflight = new WeakMap<object, Map<string, Promise<TokenEstimationResult>>>();
  readonly #preparedInflight = new WeakMap<object, Map<string, Promise<TokenEstimationResult>>>();
  constructor(inner: TokenEstimator) {
    this.#inner = inner;
  }
  async estimate(
    opts: LanguageModelV3CallOptions,
    modelId: string | undefined,
    provider: string | undefined,
    failureScope?: object,
    execution?: TokenCountExecution,
  ): Promise<TokenEstimationResult> {
    opts.abortSignal?.throwIfAborted();
    const started = performance.now();
    try {
      if (this.#inner.preparedCounter) {
        return await this.#estimatePrepared(opts, modelId, provider, failureScope, execution);
      }
      return await this.#estimateLegacy(opts, modelId, provider, failureScope, execution);
    } catch (error) {
      observeTokenCount(execution, {
        kind: 'consumption',
        purpose: execution?.purpose ?? 'final',
        networkMs: 0,
        networkRequests: 0,
        startedAtMs: performance.timeOrigin + started,
        completedAtMs: performance.timeOrigin + performance.now(),
        waitMs: performance.now() - started,
        reuse: 'none',
        outcome: opts.abortSignal?.aborted ? 'cancelled' : 'error',
      });
      throw error;
    }
  }

  async #estimateLegacy(
    opts: LanguageModelV3CallOptions,
    modelId: string | undefined,
    provider: string | undefined,
    failureScope: object | undefined,
    execution: TokenCountExecution | undefined,
  ): Promise<TokenEstimationResult> {
    const started = performance.now();
    const consumed = (
      result: TokenEstimationResult,
      reuse: TokenCountObservation['reuse'],
    ): TokenEstimationResult => {
      observeTokenCount(execution, {
        kind: 'consumption',
        purpose: execution?.purpose ?? 'final',
        source: result.source,
        countRoute: result.countRoute,
        preparationMs: 0,
        networkMs: 0,
        networkRequests: 0,
        waitMs: performance.now() - started,
        startedAtMs: performance.timeOrigin + started,
        completedAtMs: performance.timeOrigin + performance.now(),
        reuse,
        fallbackReason: result.fallbackReason,
        outcome: result.fallbackReason ? 'fallback' : 'success',
      });
      return result;
    };
    const digest = tokenRequestDigest(opts, modelId, provider);
    const cached = this.#cache.get(digest);
    if (cached) {
      return consumed({ ...cached, reused: true }, 'success');
    }
    const previousFailure = failureScope
      ? this.#failures.get(failureScope)?.get(digest)
      : undefined;
    if (previousFailure) {
      return consumed({ ...previousFailure, reused: true }, 'failure');
    }
    const scope = failureScope ?? opts.abortSignal ?? {};
    let pending = this.#inflight.get(scope);
    if (!pending) {
      pending = new Map();
      this.#inflight.set(scope, pending);
    }
    const existing = pending?.get(digest);
    if (existing) {
      return consumed(
        { ...(await abortable(existing, opts.abortSignal)), reused: true },
        'inflight',
      );
    }
    const routeKey = `${provider}/${modelId}`;
    const cooldown = this.#cooldowns.get(routeKey);
    if (
      cooldown &&
      ((cooldown.until != null && Date.now() < cooldown.until) || cooldown.recoveryInFlight)
    ) {
      const result = {
        ...(await this.#fallback.estimate(opts, modelId, provider)),
        fallbackReason: cooldown.reason,
        countRoute: cooldown.route,
        requestDigest: digest,
        reused: false,
      };
      this.#rememberLegacyFailure(failureScope, digest, result);
      return consumed(result, 'cooldown');
    }
    const lease = this.#budgetFor(scope).reserve(execution?.purpose ?? 'final');
    const recovery = lease ? this.#beginRecovery(cooldown) : undefined;
    const operation = executeLegacyCount(
      this.#inner,
      this.#fallback,
      opts,
      modelId,
      provider,
      failureScope,
      execution,
      lease,
    ).then((result) => {
      opts.abortSignal?.throwIfAborted();
      const counted = { ...result, requestDigest: digest, reused: false };
      if (result.source === 'api' || result.source === 'api-surrogate') {
        this.#cache.set(digest, counted);
      } else {
        this.#rememberLegacyFailure(failureScope, digest, counted);
      }
      if (lease) {
        this.#recordRouteOutcome(routeKey, result);
      }
      return counted;
    });
    pending?.set(digest, operation);
    try {
      return consumed(await operation, 'none');
    } finally {
      pending?.delete(digest);
      if (recovery) {
        recovery.recoveryInFlight = false;
      }
    }
  }

  async #estimatePrepared(
    opts: LanguageModelV3CallOptions,
    modelId: string | undefined,
    provider: string | undefined,
    failureScope: object | undefined,
    execution: TokenCountExecution | undefined,
  ): Promise<TokenEstimationResult> {
    const counter = this.#inner.preparedCounter;
    if (!counter) {
      return this.#inner.estimate(opts, modelId, provider, failureScope, execution);
    }
    const started = performance.now();
    const scope = failureScope ?? {};
    if (this.#preparationTimeouts.has(scope)) {
      return this.#preparationFallback(opts, modelId, provider, 'timeout', execution, started);
    }
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new DOMException('Count preparation deadline exceeded', 'TimeoutError')),
      3_000,
    );
    const preparationSignal = opts.abortSignal
      ? AbortSignal.any([opts.abortSignal, deadline.signal])
      : deadline.signal;
    let prepared: CountPreparation;
    try {
      prepared = await abortable(
        () => counter.prepareCount({ ...opts, abortSignal: preparationSignal }, modelId, provider),
        preparationSignal,
      );
    } catch {
      opts.abortSignal?.throwIfAborted();
      if (deadline.signal.aborted) {
        this.#preparationTimeouts.add(scope);
      }
      return this.#preparationFallback(
        opts,
        modelId,
        provider,
        deadline.signal.aborted ? 'timeout' : 'provider-error',
        execution,
        started,
      );
    } finally {
      clearTimeout(timer);
    }
    opts.abortSignal?.throwIfAborted();
    const preparationMs = performance.now() - started;
    const remainingLookupMs = Math.max(0, 3_000 - preparationMs);
    const digest = createHash('sha256').update(prepared.identity).digest('hex');
    const consumed = (
      result: TokenEstimationResult,
      reuse: TokenCountObservation['reuse'],
      reused = reuse === 'success' || reuse === 'inflight' || reuse === 'failure',
    ): TokenEstimationResult => {
      observeTokenCount(execution, {
        kind: 'consumption',
        purpose: execution?.purpose ?? 'final',
        requestDigest: digest,
        countRoute: prepared.routeKey,
        source: result.source ?? 'heuristic',
        preparationMs,
        networkMs: 0,
        waitMs: performance.now() - started,
        startedAtMs: performance.timeOrigin + started,
        completedAtMs: performance.timeOrigin + performance.now(),
        networkRequests: 0,
        reuse,
        fallbackReason: result.fallbackReason,
        outcome: result.fallbackReason ? 'fallback' : 'success',
        errorStatus: result.countErrorStatus,
        errorType: result.countErrorType,
        requestId: result.countRequestId,
      });
      return {
        ...result,
        requestDigest: digest,
        reused,
      };
    };

    const cached = this.#cache.get(digest);
    if (cached) {
      this.#rememberPreparedOutcome(failureScope, digest, cached);
      return consumed(cached, 'success');
    }
    const previousOutcome = failureScope
      ? this.#preparedOutcomes.get(failureScope)?.get(digest)
      : undefined;
    if (previousOutcome) {
      const reuse =
        previousOutcome.source === 'api' || previousOutcome.source === 'api-surrogate'
          ? 'success'
          : 'failure';
      return consumed(previousOutcome, reuse);
    }

    let pending = failureScope ? this.#preparedInflight.get(failureScope) : undefined;
    const existing = pending?.get(digest);
    if (existing) {
      const waiterDeadline = new AbortController();
      const waiterTimer = setTimeout(
        () =>
          waiterDeadline.abort(new DOMException('Count lookup deadline exceeded', 'TimeoutError')),
        remainingLookupMs,
      );
      const waiterSignal = opts.abortSignal
        ? AbortSignal.any([opts.abortSignal, waiterDeadline.signal])
        : waiterDeadline.signal;
      try {
        const result = await abortable(existing, waiterSignal);
        opts.abortSignal?.throwIfAborted();
        return consumed(result, 'inflight');
      } catch (error) {
        opts.abortSignal?.throwIfAborted();
        if (!waiterDeadline.signal.aborted) {
          throw error;
        }
        const fallback = await abortable(prepared.fallback, opts.abortSignal);
        // This waiter's deadline does not replace the owned operation's eventual outcome.
        return consumed(
          {
            ...fallback,
            source: 'heuristic',
            fallbackReason: 'timeout',
            countRoute: prepared.routeKey,
          },
          'inflight',
          false,
        );
      } finally {
        clearTimeout(waiterTimer);
      }
    }

    const cooldown = this.#cooldowns.get(prepared.routeKey);
    if (
      cooldown &&
      ((cooldown.until != null && Date.now() < cooldown.until) || cooldown.recoveryInFlight)
    ) {
      opts.abortSignal?.throwIfAborted();
      const fallback = await abortable(prepared.fallback, opts.abortSignal);
      opts.abortSignal?.throwIfAborted();
      const result: TokenEstimationResult = {
        ...fallback,
        source: 'heuristic',
        fallbackReason: cooldown.reason,
        countRoute: prepared.routeKey,
      };
      this.#rememberPreparedOutcome(failureScope, digest, result);
      return consumed(result, 'cooldown');
    }

    if (failureScope && !pending) {
      pending = new Map();
      this.#preparedInflight.set(failureScope, pending);
    }
    const lease =
      prepared.kind === 'api' && remainingLookupMs > 0
        ? this.#budgetFor(scope).reserve(execution?.purpose ?? 'final')
        : null;
    if (prepared.kind === 'api' && !lease) {
      const fallback = await abortable(prepared.fallback, opts.abortSignal);
      const result: TokenEstimationResult = {
        ...fallback,
        source: 'heuristic',
        fallbackReason: remainingLookupMs <= 0 ? 'timeout' : 'counting-budget-exhaustion',
        countRoute: prepared.routeKey,
      };
      this.#rememberPreparedOutcome(failureScope, digest, result);
      return consumed(result, 'none');
    }
    const recovery = prepared.kind === 'api' ? this.#beginRecovery(cooldown) : undefined;
    const operation = executePreparedCount(
      prepared,
      opts.abortSignal,
      execution,
      Math.min(lease?.timeoutMs ?? 3_000, remainingLookupMs),
      lease ?? undefined,
    ).then((result) => {
      opts.abortSignal?.throwIfAborted();
      const counted = { ...result, requestDigest: digest, reused: false };
      if (
        prepared.kind === 'api' &&
        prepared.cacheable &&
        (result.source === 'api' || result.source === 'api-surrogate')
      ) {
        this.#cache.set(digest, counted);
      }
      this.#rememberPreparedOutcome(failureScope, digest, counted);
      if (prepared.kind === 'api') {
        this.#recordRouteOutcome(prepared.routeKey, result);
      }
      return counted;
    });
    pending?.set(digest, operation);
    try {
      return consumed(await operation, 'none');
    } finally {
      pending?.delete(digest);
      if (recovery) {
        recovery.recoveryInFlight = false;
      }
    }
  }

  #beginRecovery(cooldown: CountCooldown | undefined): CountCooldown | undefined {
    if (!cooldown || cooldown.until == null) {
      return undefined;
    }
    cooldown.recoveryInFlight = true;
    return cooldown;
  }

  #recordRouteOutcome(routeKey: string, result: TokenEstimationResult): void {
    if (result.source === 'api' || result.source === 'api-surrogate') {
      this.#cooldowns.delete(routeKey);
      return;
    }
    const previous = this.#cooldowns.get(routeKey);
    const reason = result.fallbackReason;
    let duration: number | undefined;
    let failures = previous?.consecutiveTransientFailures ?? 0;
    if (reason === 'rate-limit' || result.retryAfterMs != null) {
      const retry = result.retryAfterMs;
      duration =
        retry != null && Number.isFinite(retry) && retry >= 0 ? Math.min(retry, 30_000) : 5_000;
    } else if (reason === 'authorization-failure' || reason === 'configuration-error') {
      duration = 30_000;
    } else if (
      reason === 'timeout' ||
      reason === 'invalid-response' ||
      (reason === 'provider-error' &&
        (result.countErrorStatus == null || result.countErrorStatus >= 500))
    ) {
      failures++;
      if (failures >= 2 || previous?.recoveryInFlight) {
        duration = 5_000;
      }
    } else {
      // A rejected payload does not establish a route outage or extend one.
      this.#cooldowns.delete(routeKey);
      return;
    }
    this.#cooldowns.set(routeKey, {
      until: duration != null ? Date.now() + duration : undefined,
      reason: reason === 'rate-limit' ? 'rate-limit-retry-after' : (reason ?? 'provider-error'),
      route: result.countRoute,
      consecutiveTransientFailures: failures,
      recoveryInFlight: false,
    });
  }

  #budgetFor(scope: object): TokenCountBudget {
    let budget = this.#budgets.get(scope);
    if (!budget) {
      budget = new TokenCountBudget();
      this.#budgets.set(scope, budget);
    }
    return budget;
  }

  async #preparationFallback(
    opts: LanguageModelV3CallOptions,
    modelId: string | undefined,
    provider: string | undefined,
    reason: 'timeout' | 'provider-error',
    execution: TokenCountExecution | undefined,
    started: number,
  ): Promise<TokenEstimationResult> {
    const counter = this.#inner.preparedCounter;
    if (!counter) {
      throw new Error('Prepared counter is unavailable');
    }
    const preparationMs = performance.now() - started;
    const fallback = await abortable(
      () => counter.estimateFallback(opts, modelId, provider),
      opts.abortSignal,
    );
    opts.abortSignal?.throwIfAborted();
    observeTokenCount(execution, {
      kind: 'consumption',
      purpose: execution?.purpose ?? 'final',
      source: 'heuristic',
      preparationMs,
      networkMs: 0,
      networkRequests: 0,
      startedAtMs: performance.timeOrigin + started,
      completedAtMs: performance.timeOrigin + performance.now(),
      waitMs: performance.now() - started,
      reuse: 'none',
      fallbackReason: reason,
      outcome: 'fallback',
    });
    return { ...fallback, source: 'heuristic', fallbackReason: reason, reused: false };
  }

  #rememberLegacyFailure(
    scope: object | undefined,
    digest: string,
    result: TokenEstimationResult,
  ): void {
    if (!scope) {
      return;
    }
    let failures = this.#failures.get(scope);
    if (!failures) {
      failures = new TtlLruCache({ maxEntries: 128, positiveTtlMs: 30_000 });
      this.#failures.set(scope, failures);
    }
    failures.set(digest, result);
  }

  #rememberPreparedOutcome(
    failureScope: object | undefined,
    digest: string,
    result: TokenEstimationResult,
  ): void {
    if (!failureScope) {
      return;
    }
    let outcomes = this.#preparedOutcomes.get(failureScope);
    if (!outcomes) {
      outcomes = new Map();
      this.#preparedOutcomes.set(failureScope, outcomes);
    }
    outcomes.set(digest, result);
  }
}
