import { createHash } from 'node:crypto';
import type { ProviderOptions } from '@ai-sdk/provider-utils';
import { isRecord } from '../../util/type-guards.ts';
import { detectProvider } from './model-provider.service.ts';
import { resolveContextPlan } from '../messaging/model-context-plan.ts';

type AgentReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
type AgentVerbosity = 'low' | 'medium' | 'high';
type AgentProcessingTier = 'standard' | 'fast' | 'ultrafast';

export type AgentModelSettings = { providerOptions: ProviderOptions };

/**
 * The settings a run hands to the model: the plan's output cap, when the model's output limit is
 * known, plus any provider options.
 */
export type RunModelSettings = { maxOutputTokens?: number; providerOptions?: ProviderOptions };

export type ResolvedAgentModelConfig = {
  modelId: string;
  modelSettings?: AgentModelSettings;
};

const CONFIGURABLE_MODELS = new Set(['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-sol']);
const LEGACY_ULTRAFAST_MODEL = 'gpt-6-astra-ultrafast';
const ASTRA_MODEL = 'gpt-6-astra';
const MANTLE_MODEL_PREFIX = 'openai.';

/**
 * Request defaults for OpenAI models served through Bedrock Mantle (`openai.`-prefixed ids).
 * Explicit inference settings are applied on top of these. Mantle never returns reasoning
 * summaries, so none are requested.
 */
export const MANTLE_OPENAI_DEFAULTS = {
  forceReasoning: true,
  reasoningEffort: 'medium',
  store: false,
} as const;

type ClaudeRoute = 'amazon-bedrock' | 'anthropic';

const CLAUDE_THINKING: Record<ClaudeRoute, { type: 'adaptive'; display?: 'summarized' }> = {
  'amazon-bedrock': { type: 'adaptive', display: 'summarized' },
  anthropic: { type: 'adaptive' },
};

function configError(modelId: string, field: string, detail: string): Error {
  return new Error(`AGENT_CONFIG.${field} for model ${modelId}: ${detail}`);
}

function isReasoningEffort(value: unknown): value is AgentReasoningEffort {
  return (
    value === 'none' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh' ||
    value === 'max'
  );
}

function isVerbosity(value: unknown): value is AgentVerbosity {
  return value === 'low' || value === 'medium' || value === 'high';
}

function isProcessingTier(value: unknown): value is AgentProcessingTier {
  return value === 'standard' || value === 'fast' || value === 'ultrafast';
}

/** Validates the owner-edited settings and translates them for the selected model route. */
export function resolveAgentModelConfig(
  modelId: string,
  options?: unknown,
): ResolvedAgentModelConfig {
  const legacyUltrafast = modelId === LEGACY_ULTRAFAST_MODEL;
  if (modelId === ASTRA_MODEL || legacyUltrafast) {
    modelId = `${MANTLE_MODEL_PREFIX}${ASTRA_MODEL}`;
  }
  if (options === undefined && !legacyUltrafast) {
    return { modelId };
  }
  if (options === undefined) {
    options = {};
  }
  if (!isRecord(options)) {
    throw configError(modelId, 'inference settings', 'expected an object');
  }
  for (const field of Object.keys(options)) {
    if (field !== 'reasoningEffort' && field !== 'verbosity' && field !== 'processingTier') {
      throw configError(modelId, field, 'unsupported setting');
    }
  }

  const rawReasoningEffort = options.reasoningEffort;
  const rawVerbosity = options.verbosity;
  let rawProcessingTier = options.processingTier;
  if (rawProcessingTier === undefined && legacyUltrafast) {
    rawProcessingTier = 'ultrafast';
  }
  const isMantle = modelId.startsWith(MANTLE_MODEL_PREFIX);
  const unprefixedId = isMantle ? modelId.slice(MANTLE_MODEL_PREFIX.length) : modelId;
  const canonicalId = unprefixedId === LEGACY_ULTRAFAST_MODEL ? ASTRA_MODEL : unprefixedId;

  if (rawReasoningEffort !== undefined && !isReasoningEffort(rawReasoningEffort)) {
    throw configError(modelId, 'reasoningEffort', 'expected none, low, medium, high, xhigh or max');
  }
  if (rawVerbosity !== undefined && !isVerbosity(rawVerbosity)) {
    throw configError(modelId, 'verbosity', 'expected low, medium or high');
  }
  if (rawProcessingTier !== undefined && !isProcessingTier(rawProcessingTier)) {
    throw configError(modelId, 'processingTier', 'expected standard, fast or ultrafast');
  }
  const reasoningEffort = isReasoningEffort(rawReasoningEffort) ? rawReasoningEffort : undefined;
  const verbosity = isVerbosity(rawVerbosity) ? rawVerbosity : undefined;
  const processingTier = isProcessingTier(rawProcessingTier) ? rawProcessingTier : undefined;
  const hasExplicitSettings =
    reasoningEffort !== undefined || verbosity !== undefined || processingTier !== undefined;
  if (!hasExplicitSettings) {
    return { modelId };
  }
  const claudeRoute = claudeRouteOf(modelId);
  if (claudeRoute !== undefined) {
    return resolveClaudeModelConfig(modelId, claudeRoute, {
      reasoningEffort,
      verbosity,
      processingTier,
    });
  }
  if (!CONFIGURABLE_MODELS.has(canonicalId)) {
    let field = 'processingTier';
    if (reasoningEffort !== undefined) {
      field = 'reasoningEffort';
    } else if (verbosity !== undefined) {
      field = 'verbosity';
    }
    throw configError(modelId, field, 'this model does not support explicit inference controls');
  }
  if (reasoningEffort === 'none' && canonicalId !== 'gpt-6-sol' && canonicalId !== 'gpt-6-luna') {
    throw configError(modelId, 'reasoningEffort', 'none is not supported');
  }
  if (
    processingTier !== undefined &&
    isMantle &&
    (canonicalId !== ASTRA_MODEL || processingTier === 'fast')
  ) {
    throw configError(modelId, 'processingTier', 'Mantle supports standard and ultrafast on Astra');
  }
  if (processingTier === 'ultrafast' && canonicalId !== ASTRA_MODEL) {
    throw configError(modelId, 'processingTier', 'ultrafast is only supported for gpt-6-astra');
  }

  const openai: {
    forceReasoning?: boolean;
    reasoningEffort?: string;
    store?: boolean;
    textVerbosity?: string;
    serviceTier?: string;
  } = isMantle ? { ...MANTLE_OPENAI_DEFAULTS } : {};
  if (reasoningEffort !== undefined) {
    openai.reasoningEffort = reasoningEffort;
  }
  if (verbosity !== undefined) {
    openai.textVerbosity = verbosity;
  }
  if (processingTier === 'standard') {
    openai.serviceTier = 'default';
  } else if (processingTier === 'fast') {
    openai.serviceTier = 'fast';
  } else if (processingTier === 'ultrafast') {
    openai.serviceTier = 'ultrafast';
  }
  return {
    modelId,
    modelSettings: { providerOptions: { openai } },
  };
}

function claudeRouteOf(modelId: string): ClaudeRoute | undefined {
  const provider = detectProvider(modelId);
  if (provider === 'amazon-bedrock' || provider === 'anthropic') {
    return provider;
  }
  return undefined;
}

/**
 * Claude accepts only a reasoning effort. It keeps adaptive thinking on and caps how much the model
 * thinks.
 */
function resolveClaudeModelConfig(
  modelId: string,
  route: ClaudeRoute,
  settings: {
    reasoningEffort?: AgentReasoningEffort;
    verbosity?: AgentVerbosity;
    processingTier?: AgentProcessingTier;
  },
): ResolvedAgentModelConfig {
  if (settings.verbosity !== undefined) {
    throw configError(modelId, 'verbosity', 'not supported on Claude models');
  }
  if (settings.processingTier !== undefined) {
    throw configError(modelId, 'processingTier', 'not supported on Claude models');
  }
  const effort = settings.reasoningEffort;
  if (effort === undefined) {
    return { modelId };
  }
  if (effort === 'none') {
    throw configError(modelId, 'reasoningEffort', 'none is not supported');
  }
  return {
    modelId,
    modelSettings: {
      providerOptions: { anthropic: { thinking: { ...CLAUDE_THINKING[route] }, effort } },
    },
  };
}

/**
 * Stable per-agent routing key for OpenAI prompt caching. Hashed so the agent id never leaves the
 * runtime, and short enough for the provider's 64-character limit.
 */
export function promptCacheKeyFor(agentId: string): string {
  return `agent:${createHash('sha256').update(agentId).digest('hex').slice(0, 32)}`;
}

/**
 * The runtime's baseline settings for a model route: reasoning defaults per provider, plus the
 * per-agent cache key on routes that speak the OpenAI Responses protocol.
 */
export function defaultModelSettings(
  modelName: string,
  agentId: string,
): AgentModelSettings | undefined {
  const provider = detectProvider(modelName);
  switch (provider) {
    case 'amazon-bedrock':
    case 'anthropic':
      return { providerOptions: { anthropic: { thinking: { ...CLAUDE_THINKING[provider] } } } };
    case 'amazon-bedrock-mantle':
      return {
        providerOptions: {
          openai: { ...MANTLE_OPENAI_DEFAULTS, promptCacheKey: promptCacheKeyFor(agentId) },
        },
      };
    case 'openai':
      return { providerOptions: { openai: { promptCacheKey: promptCacheKeyFor(agentId) } } };
    default:
      return undefined;
  }
}

/**
 * Combines the runtime defaults with the owner's settings without mutating either. The owner wins
 * per field; provider namespaces merge one level deep, so setting one OpenAI option keeps the
 * defaults for the others. An owner field left `undefined` is treated as unset and keeps the
 * default.
 */
export function mergeModelSettings(
  defaults: AgentModelSettings | undefined,
  owner: AgentModelSettings | undefined,
): AgentModelSettings | undefined {
  if (!defaults) {
    return owner;
  }
  if (!owner) {
    return defaults;
  }
  const providerOptions: ProviderOptions = {};
  for (const [namespace, options] of Object.entries(defaults.providerOptions)) {
    providerOptions[namespace] = { ...options };
  }
  for (const [namespace, options] of Object.entries(owner.providerOptions)) {
    providerOptions[namespace] = { ...providerOptions[namespace], ...definedFields(options) };
  }
  return { providerOptions };
}

function definedFields(options: ProviderOptions[string]): ProviderOptions[string] {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
}

/**
 * The settings both execution paths hand to the model for one agent: the merged provider options
 * and the model plan's output cap. Models without a known output limit get no cap.
 */
export function resolveRunModelSettings(
  modelName: string,
  agentId: string,
  ownerSettings: AgentModelSettings | undefined,
): RunModelSettings | undefined {
  const { maxOutputTokens } = resolveContextPlan(modelName);
  const merged = mergeModelSettings(defaultModelSettings(modelName, agentId), ownerSettings);
  if (maxOutputTokens === undefined) {
    return merged;
  }
  if (!merged) {
    return { maxOutputTokens };
  }
  return { maxOutputTokens, providerOptions: merged.providerOptions };
}
