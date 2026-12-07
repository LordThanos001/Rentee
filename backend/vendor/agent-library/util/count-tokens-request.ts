import { createHash } from 'node:crypto';
import type { LanguageModelV3CallOptions } from '@ai-sdk/provider';
import type { TokenEstimator, TokenEstimationResult } from './token-estimator.ts';
import { abortable } from './abortable.ts';
import type { CountBudgetLease } from './token-count-budget.ts';
import { isRecord } from './type-guards.ts';
import type {
  CountFailureReason,
  CountPreparation,
  TokenCountExecution,
} from './prepared-token-count.ts';
import { observeTokenCount } from './prepared-token-count.ts';

/** Sanitized provider failure data for count recovery and operation telemetry. */
export class TokenCountTransportError extends Error {
  readonly status: number;
  readonly errorType?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly configurationError?: boolean;

  constructor(details: {
    status: number;
    errorType?: string;
    requestId?: string;
    retryAfterMs?: number;
    configurationError?: boolean;
  }) {
    super(
      details.errorType === 'invalid_response'
        ? 'Invalid token count response'
        : `Token count request failed: ${details.status}`,
    );
    this.name = 'TokenCountTransportError';
    this.status = details.status;
    this.errorType = details.errorType;
    this.requestId = safeTokenCountRequestId(details.requestId);
    this.retryAfterMs = details.retryAfterMs;
    this.configurationError = details.configurationError;
  }
}

/** Preserve correlation IDs verbatim only when they are bounded, non-content identifiers. */
export function safeTokenCountRequestId(value: string | undefined): string | undefined {
  return value !== undefined && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

/** Execute one prepared count under the owner's cancellation and a bounded count deadline. */
export async function executePreparedCount(
  preparation: CountPreparation,
  signal: AbortSignal | undefined,
  execution: TokenCountExecution | undefined,
  timeoutMs = 3_000,
  lease?: CountBudgetLease,
): Promise<TokenEstimationResult> {
  signal?.throwIfAborted();
  const started = performance.now();
  if (preparation.kind === 'unavailable') {
    const fallback = await abortable(preparation.fallback, signal);
    signal?.throwIfAborted();
    return {
      ...fallback,
      source: 'heuristic',
      fallbackReason: preparation.reason,
      countRoute: preparation.routeKey,
      latencyMs: performance.now() - started,
      reused: false,
    };
  }

  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new DOMException('Count deadline exceeded', 'TimeoutError')),
    Math.max(0, Math.min(timeoutMs, 3_000)),
  );
  const countSignal = signal ? AbortSignal.any([deadline.signal, signal]) : deadline.signal;
  let reason: CountFailureReason = 'provider-error';
  let retryAfterMs: number | undefined;
  let countErrorStatus: number | undefined;
  let countErrorType: string | undefined;
  let countRequestId: string | undefined;
  let networkMs = 0;
  let result: TokenEstimationResult | undefined;
  try {
    let tokens: number;
    try {
      tokens = await abortable(() => preparation.execute(countSignal), countSignal);
    } finally {
      networkMs = performance.now() - started;
      lease?.settle(networkMs);
      clearTimeout(timer);
    }
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(tokens) || tokens <= 0) {
      reason = 'invalid-response';
      throw new Error('Invalid token count');
    }
    result = {
      tokens,
      estimator: preparation.estimator,
      source: preparation.source,
      countRoute: preparation.routeKey,
      latencyMs: performance.now() - started,
      reused: false,
    };
  } catch (error) {
    if (error instanceof TokenCountTransportError) {
      countErrorType = error.errorType;
      countRequestId = error.requestId;
    }
    signal?.throwIfAborted();
    if (isRecord(error) && typeof error.status === 'number') {
      countErrorStatus = error.status;
    }
    if (deadline.signal.aborted) {
      reason = 'timeout';
    } else if (
      error instanceof TokenCountTransportError &&
      error.errorType === 'invalid_response'
    ) {
      reason = 'invalid-response';
    } else if (isRecord(error) && error.status === 429) {
      reason = 'rate-limit';
      if (
        typeof error.retryAfterMs === 'number' &&
        Number.isFinite(error.retryAfterMs) &&
        error.retryAfterMs >= 0
      ) {
        retryAfterMs = Math.min(30_000, Math.max(0, error.retryAfterMs));
      }
    } else if (isRecord(error) && (error.status === 401 || error.status === 403)) {
      reason = 'authorization-failure';
    } else if (
      countErrorStatus === 404 ||
      (error instanceof TokenCountTransportError &&
        (error.configurationError ||
          ['model_not_found', 'unsupported_model', 'configuration_error'].includes(
            error.errorType ?? '',
          )))
    ) {
      reason = 'configuration-error';
    }
    const fallback = await abortable(preparation.fallback, signal);
    signal?.throwIfAborted();
    result = {
      ...fallback,
      source: 'heuristic',
      fallbackReason: reason,
      ...(retryAfterMs != null && { retryAfterMs }),
      ...(countErrorStatus != null && { countErrorStatus }),
      ...(countErrorType != null && { countErrorType }),
      ...(countRequestId != null && { countRequestId }),
      countRoute: preparation.routeKey,
      latencyMs: performance.now() - started,
      reused: false,
    };
  } finally {
    clearTimeout(timer);
    let outcome: 'success' | 'fallback' | 'cancelled' | 'error' = 'error';
    if (signal?.aborted) {
      outcome = 'cancelled';
    } else if (result) {
      outcome = result.fallbackReason ? 'fallback' : 'success';
    }
    observeTokenCount(execution, {
      kind: 'operation',
      purpose: execution?.purpose ?? 'final',
      requestDigest: createHash('sha256').update(preparation.identity).digest('hex'),
      countRoute: preparation.routeKey,
      source: result?.source ?? preparation.source,
      preparationMs: 0,
      networkMs,
      waitMs: networkMs,
      networkRequests: 1,
      reuse: 'none',
      outcome,
      fallbackReason: result?.fallbackReason,
      errorStatus: countErrorStatus,
      errorType: countErrorType,
      requestId: countRequestId,
    });
  }
  return result;
}

/**
 * Compatibility for opaque custom counters. Charge their entire estimate wait conservatively;
 * it cannot establish remote-operation telemetry or separate a counter's hidden local fallback.
 */
export async function executeLegacyCount(
  estimator: TokenEstimator,
  fallback: TokenEstimator,
  opts: LanguageModelV3CallOptions,
  modelId: string | undefined,
  provider: string | undefined,
  scope: object | undefined,
  execution: TokenCountExecution | undefined,
  lease: CountBudgetLease | null,
): Promise<TokenEstimationResult> {
  opts.abortSignal?.throwIfAborted();
  const localFallback = async (reason: string): Promise<TokenEstimationResult> => ({
    ...(await abortable(() => fallback.estimate(opts, modelId, provider), opts.abortSignal)),
    source: 'heuristic',
    fallbackReason: reason,
  });
  if (!lease) {
    return localFallback('counting-budget-exhaustion');
  }
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new DOMException('Count deadline exceeded', 'TimeoutError')),
    lease.timeoutMs,
  );
  const signal = opts.abortSignal
    ? AbortSignal.any([opts.abortSignal, deadline.signal])
    : deadline.signal;
  const started = performance.now();
  try {
    try {
      return await abortable(
        () =>
          estimator.estimate({ ...opts, abortSignal: signal }, modelId, provider, scope, execution),
        signal,
      );
    } finally {
      lease.settle(performance.now() - started);
      clearTimeout(timer);
    }
  } catch {
    opts.abortSignal?.throwIfAborted();
    return localFallback(deadline.signal.aborted ? 'timeout' : 'provider-error');
  }
}

/** Shared I/O budget and provenance. Counters never own generation retries. */
export async function countTokensRequest(
  opts: LanguageModelV3CallOptions,
  modelId: string | undefined,
  provider: string | undefined,
  fallback: TokenEstimator,
  estimator: string,
  count: ((signal: AbortSignal) => Promise<number>) | null,
  source: 'api' | 'api-surrogate' = 'api',
): Promise<TokenEstimationResult> {
  const common = {
    routeKey: `${provider}/${modelId}`,
    identity: '',
    estimator,
    fallback: () => fallback.estimate(opts, modelId, provider),
  };
  const preparation: CountPreparation = count
    ? { ...common, kind: 'api', source, cacheable: false, execute: count }
    : { ...common, kind: 'unavailable', reason: 'unsupported-part' };
  return executePreparedCount(preparation, opts.abortSignal, undefined);
}

/** Count backoff accepts nonnegative delta-seconds or the standard IMF-fixdate HTTP date. */
export function countRetryAfterMs(value: string | null, now = Date.now()): number | undefined {
  const header = value?.trim();
  if (!header) {
    return undefined;
  }
  if (/^\d+$/.test(header)) {
    const duration = Number(header) * 1_000;
    return Number.isFinite(duration) ? Math.min(30_000, duration) : undefined;
  }
  if (
    !/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
      header,
    )
  ) {
    return undefined;
  }
  const date = Date.parse(header);
  if (!Number.isFinite(date) || new Date(date).toUTCString() !== header) {
    return undefined;
  }
  return Math.min(30_000, Math.max(0, date - now));
}
