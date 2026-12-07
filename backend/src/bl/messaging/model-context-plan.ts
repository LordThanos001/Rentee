/**
 * Per-model limits and context budgets for deployed agents.
 *
 * Each policy carries the model family's context window, output limit and truncation policy;
 * `executionBudget` turns them into the output cap, the prompt budget (window minus the output
 * cap) and the compaction trigger.
 *
 * Matching is exact-name first, then longest prefix, then a conservative fallback for models whose
 * output limit is unknown: no output cap is sent, and the budget is the 200k window with a 160k
 * trigger, without an output reserve.
 */
import { executionBudget } from '../agent/agent-library.ts';

export type ContextPlan = {
  /** Output cap sent with every model call; absent when the model's output limit is unknown. */
  maxOutputTokens?: number;
  /** Hard prompt budget enforced by ContextBudgetGuardMiddleware. */
  contextBudgetTokens: number;
  /** CompactionMiddleware activation threshold. */
  triggerTokens: number;
  /** Hot-zone budget kept after compaction. */
  keepRecentTokens: number;
};

/** How a model's conversation history is projected before it is sent. */
export type HistoryPolicy = {
  /** Key into the vendor content-part exclusions (`excludedMessageTypesFor`). */
  vendor: string;
  /** The model's transport accepts reasoning parts replayed from earlier turns. */
  reasoningReplay: boolean;
};

/** The model family's limits that the execution budget is derived from. */
export type ModelLimits = {
  contextWindowTokens: number;
  /** The model's own output limit; absent when it is unknown. */
  maxOutputTokens?: number;
  truncationPolicy: { reserveTokens: number; triggerRatio: number };
};

type ModelPolicy = HistoryPolicy & ModelLimits;

const WINDOW_CAP_TOKENS = 350_000;
const TRIGGER_CAP_TOKENS = 200_000;
const KEEP_RECENT_TOKENS = 30_000;

const FALLBACK_POLICY: ModelPolicy = {
  vendor: 'unknown',
  reasoningReplay: false,
  contextWindowTokens: 200_000,
  truncationPolicy: { reserveTokens: 40_000, triggerRatio: 0.8 },
};

const ANTHROPIC_1M: ModelPolicy = {
  vendor: 'anthropic',
  reasoningReplay: false,
  contextWindowTokens: 1_000_000,
  maxOutputTokens: 128_000,
  truncationPolicy: { reserveTokens: 15_000, triggerRatio: 0.8 },
};

const GEMINI_1M: ModelPolicy = {
  vendor: 'google',
  reasoningReplay: false,
  contextWindowTokens: 1_048_576,
  maxOutputTokens: 65_536,
  truncationPolicy: { reserveTokens: 100_000, triggerRatio: 0.8 },
};

const OPUS_4_5: ModelPolicy = {
  vendor: 'anthropic',
  reasoningReplay: false,
  contextWindowTokens: 200_000,
  maxOutputTokens: 65_536,
  truncationPolicy: { reserveTokens: 50_000, triggerRatio: 0.75 },
};

const EXACT_POLICIES: Record<string, ModelPolicy> = {
  'claude-opus-4-5': OPUS_4_5,
  'global.anthropic.claude-opus-4-5-20251101-v1:0': OPUS_4_5,
};

/** Longest-prefix wins; keep more-specific prefixes above shorter ones. */
const PREFIX_POLICIES: ReadonlyArray<readonly [string, ModelPolicy]> = [
  ['global.anthropic.', ANTHROPIC_1M],
  ['claude-', ANTHROPIC_1M],
  ['google/gemini', GEMINI_1M],
  ['gemini-', GEMINI_1M],
  [
    'gpt-',
    {
      vendor: 'openai',
      reasoningReplay: true,
      contextWindowTokens: 200_000,
      maxOutputTokens: 32_768,
      truncationPolicy: { reserveTokens: 40_000, triggerRatio: 0.8 },
    },
  ],
  // Bedrock Mantle OpenAI models (openai.gpt-5.6-sol/terra/luna): 272k window
  // per the platform model registry.
  [
    'openai.gpt-',
    {
      vendor: 'openai',
      reasoningReplay: true,
      contextWindowTokens: 272_000,
      maxOutputTokens: 128_000,
      truncationPolicy: { reserveTokens: 40_000, triggerRatio: 0.8 },
    },
  ],
  [
    'grok-',
    {
      vendor: 'xai',
      reasoningReplay: false,
      contextWindowTokens: 256_000,
      maxOutputTokens: 32_768,
      truncationPolicy: { reserveTokens: 40_000, triggerRatio: 0.8 },
    },
  ],
];

function resolveModelPolicy(modelName: string): ModelPolicy {
  return (
    EXACT_POLICIES[modelName] ??
    PREFIX_POLICIES.find(([prefix]) => modelName.startsWith(prefix))?.[1] ??
    FALLBACK_POLICY
  );
}

/** The model's vendor and reasoning-replay ability, for the provider projection. */
export function resolveHistoryPolicy(modelName: string): HistoryPolicy {
  const { vendor, reasoningReplay } = resolveModelPolicy(modelName);
  return { vendor, reasoningReplay };
}

/** The model family's window, output limit and truncation policy. */
export function resolveModelLimits(modelName: string): ModelLimits {
  const { contextWindowTokens, maxOutputTokens, truncationPolicy } = resolveModelPolicy(modelName);
  if (maxOutputTokens === undefined) {
    return { contextWindowTokens, truncationPolicy };
  }
  return { contextWindowTokens, maxOutputTokens, truncationPolicy };
}

/**
 * Budget for a model whose output limit is unknown: no output reserve and no output cap, so the
 * request is sent exactly as it was before per-model limits existed.
 */
function uncappedContextPlan(limits: ModelLimits): ContextPlan {
  const contextBudgetTokens = Math.min(limits.contextWindowTokens, WINDOW_CAP_TOKENS);
  const policyTrigger = Math.max(
    contextBudgetTokens - limits.truncationPolicy.reserveTokens,
    Math.floor(contextBudgetTokens * limits.truncationPolicy.triggerRatio),
  );
  return {
    contextBudgetTokens,
    triggerTokens: Math.min(TRIGGER_CAP_TOKENS, policyTrigger),
    keepRecentTokens: KEEP_RECENT_TOKENS,
  };
}

export function resolveContextPlan(modelName: string): ContextPlan {
  const limits = resolveModelLimits(modelName);
  const { maxOutputTokens, contextWindowTokens, truncationPolicy } = limits;
  if (maxOutputTokens === undefined) {
    return uncappedContextPlan(limits);
  }
  const budget = executionBudget({ maxOutputTokens, contextWindowTokens, truncationPolicy });
  return {
    maxOutputTokens: budget.maxOutputTokens,
    contextBudgetTokens: budget.contextWindowBudgetTokens,
    triggerTokens: budget.triggerTokens,
    keepRecentTokens: KEEP_RECENT_TOKENS,
  };
}
