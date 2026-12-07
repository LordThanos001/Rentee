/**
 * Per-model execution budget: the output cap, the prompt window left after reserving that
 * output, and the compaction trigger inside the window.
 *
 * The output cap is the model's limit clamped to 20k; the window is the context window minus
 * the output cap, clamped to 350k; the trigger is the truncation policy's threshold (reserve or
 * ratio, whichever is later), clamped to 200k and kept below the window by a 1% plus 1,024
 * token margin, which leaves room for a budget guard's safety allowance.
 *
 * @example
 * executionBudget({
 *   maxOutputTokens: 128_000,
 *   contextWindowTokens: 1_000_000,
 *   truncationPolicy: { reserveTokens: 15_000, triggerRatio: 0.8 },
 * });
 * // → { maxOutputTokens: 20_000, contextWindowBudgetTokens: 350_000, triggerTokens: 200_000 }
 */
export function executionBudget(input: {
  maxOutputTokens: number;
  contextWindowTokens: number;
  truncationPolicy: { reserveTokens: number; triggerRatio: number };
}): { maxOutputTokens: number; contextWindowBudgetTokens: number; triggerTokens: number } {
  const { contextWindowTokens, truncationPolicy } = input;

  const COMPACTION_TRIGGER_TOKENS = 200_000;
  const maxAllowedOutputTokens = Math.min(input.maxOutputTokens, 20_000);
  const maxAllowedWindowTokens = Math.min(contextWindowTokens - maxAllowedOutputTokens, 350_000);
  const policyTriggerTokens = Math.max(
    maxAllowedWindowTokens - truncationPolicy.reserveTokens,
    Math.floor(maxAllowedWindowTokens * truncationPolicy.triggerRatio),
  );
  const triggerTokens = Math.min(
    COMPACTION_TRIGGER_TOKENS,
    policyTriggerTokens,
    Math.floor(maxAllowedWindowTokens / 1.01) - 1_024,
  );

  return {
    maxOutputTokens: maxAllowedOutputTokens,
    contextWindowBudgetTokens: maxAllowedWindowTokens,
    triggerTokens,
  };
}
