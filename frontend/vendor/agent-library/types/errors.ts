import { isRecord } from '../util/type-guards.ts';

export class AgentRetryError extends Error {
  readonly cause?: Error;
  constructor(message: string, cause?: Error) {
    super(message);
    this.name = 'AgentRetryError';
    this.cause = cause;
  }
}

export class AgentBudgetError extends Error {
  readonly budgetType: 'tokens' | 'turns' | 'time';
  constructor(message: string, budgetType: 'tokens' | 'turns' | 'time') {
    super(message);
    this.name = 'AgentBudgetError';
    this.budgetType = budgetType;
  }
}

/** The run exhausted its permitted generation continuations before completing. */
export class AgentContinuationExhaustedError extends AgentBudgetError {
  constructor() {
    super('The run could not finish within its continuation allowance.', 'turns');
    this.name = 'AgentContinuationExhaustedError';
  }
}

/** The provider's raw finish reason when the context window, not the output cap, ended a response. */
export const CONTEXT_WINDOW_EXCEEDED_RAW_REASON = 'model_context_window_exceeded';

/**
 * A step stopped because the prompt filled the model's context window. The message names the
 * "too long" condition the retry policy already escalates into compaction, so the run compacts
 * and retries instead of continuing a response that no continuation can finish.
 */
export class ContextWindowExceededError extends Error {
  constructor() {
    super('Prompt too long: the provider ended the response at its context window');
    this.name = 'ContextWindowExceededError';
  }
}

/** The provider explicitly finished with an error but supplied no concrete error object. */
export class AgentProviderFinishError extends Error {
  constructor() {
    super('The model provider ended generation with an error.');
    this.name = 'AgentProviderFinishError';
  }
}

/**
 * The model call returned no content and no output tokens. Distinct from a
 * provider error: the stream completes cleanly, it just carries nothing.
 */
export class EmptyModelResponseError extends Error {
  constructor() {
    super('The model returned an empty response');
    this.name = 'EmptyModelResponseError';
  }
}

export class FirstTokenTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`No response received from the model within ${Math.round(timeoutMs / 1000)} seconds`);
    this.name = 'FirstTokenTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Started tool work could not be confirmed settled after dispatch stopped (for example a tool
 * still running after Stop). The SDK raises it and ends the run. Tools report their own failures
 * and uncertain outcomes as results so the model can continue; they do not throw this error.
 */
export class UnsettledToolExecutionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'UnsettledToolExecutionError';
  }
}

export function isUnsettledToolExecutionError(error: unknown): boolean {
  return findNamedErrorAt(error, 'UnsettledToolExecutionError', 0) !== null;
}

/**
 * Category of an LLM call failure, emitted alongside the user-facing terminal
 * message so API consumers branch on a stable code instead of parsing prose.
 */
/** Sanitized recovery facts from a platform billing refusal, safe for visitors and history. */
export interface BillingRecovery {
  window: 'hour' | 'day';
  retryAt: number;
}

export const LlmErrorCode = {
  platformProviderUnavailable: 'platform_provider_unavailable',
  providerRateLimited: 'provider_rate_limited',
  userQuotaExhausted: 'user_quota_exhausted',
  userCreditsExhausted: 'user_credits_exhausted',
  contextTooLong: 'context_too_long',
  modelOverloaded: 'model_overloaded',
  retryExhausted: 'retry_exhausted',
  budgetExhausted: 'budget_exhausted',
  unknown: 'unknown',
} as const;

export type LlmErrorCode = (typeof LlmErrorCode)[keyof typeof LlmErrorCode];

/**
 * Hosts throw an error with this `name` to stop a run when the wallet cannot
 * cover the next model call. The prototype may be lost after the error crosses
 * the model-provider fetch boundary, so callers match on `name`.
 *
 * This is a blocked-request outcome, not a runtime fault — log it below error.
 */
export const INSUFFICIENT_CREDITS_ERROR_NAME = 'InsufficientCreditsError';

const MAX_NAMED_ERROR_UNWRAP_DEPTH = 5;

/**
 * The named credit-gate error, unwrapping AI SDK `RetryError.lastError` and
 * `Error.cause`. Duck-typed so this file stays browser-safe (no `ai` import).
 */
export function findInsufficientCreditsError(error: unknown): Error | null {
  return findNamedErrorAt(error, INSUFFICIENT_CREDITS_ERROR_NAME, 0);
}

function findNamedErrorAt(error: unknown, name: string, depth: number): Error | null {
  if (error == null || depth > MAX_NAMED_ERROR_UNWRAP_DEPTH) {
    return null;
  }
  if (error instanceof Error && error.name === name) {
    return error;
  }
  if (isRecord(error) && 'lastError' in error) {
    const nested = findNamedErrorAt(error.lastError, name, depth + 1);
    if (nested) {
      return nested;
    }
  }
  if (error instanceof Error && error.cause !== undefined) {
    return findNamedErrorAt(error.cause, name, depth + 1);
  }
  return null;
}

export function isInsufficientCreditsError(error: unknown): boolean {
  return findInsufficientCreditsError(error) !== null;
}
