import type { LanguageModelV3CallOptions } from '@ai-sdk/provider';

const SUMMARY_REQUEST = Symbol('compaction-summary-request');
type SummaryIdentity = { modelId: string; provider: string };
type SummaryOptions = LanguageModelV3CallOptions & { [SUMMARY_REQUEST]?: SummaryIdentity };

/** Request-local metadata survives middleware spreads and is omitted by provider serialization. */
export function markCompactionSummaryRequest(
  options: LanguageModelV3CallOptions,
  identity: SummaryIdentity,
): LanguageModelV3CallOptions {
  const request: SummaryOptions = { ...options, [SUMMARY_REQUEST]: identity };
  return request;
}

export function compactionSummaryRequest(options: LanguageModelV3CallOptions) {
  const summary: SummaryOptions = options;
  return summary[SUMMARY_REQUEST];
}
