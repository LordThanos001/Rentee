/**
 * Single source of the deployed agent's context-management wiring: the
 * model-middleware stack (documents as text → compaction → cache → budget
 * guard) and tool-result offloading config. Consumed by the chat path (MessagingService), the
 * channel path (createAgent buildRunConfig hook), and subagents — keep all
 * three on this factory so no execution path runs unprotected.
 *
 * Sessions without a sessionKey get NO offloading: tool results stay inline
 * rather than falling into a shared storage bucket (session isolation rule).
 */
import type { ModelProvider } from '../agent/interfaces.ts';
import type { AgentStorage } from '../../../vendor/agent-library/storage/agent-storage.ts';
import type { FileFirstConfig } from '../../../vendor/agent-library/core/file-first-offloader.ts';
import type { KernelModelMiddleware } from '../../../vendor/agent-library/kernel/middlewares/types.ts';
import { resolveContextPlan } from './model-context-plan.ts';
import { CompactionMiddleware } from '../../../vendor/agent-library/defaults/middlewares/compaction.middleware.ts';
import { InterleavedThinkingFixMiddleware } from '../../../vendor/agent-library/defaults/middlewares/interleaved-thinking-fix.middleware.ts';
import { BrokenToolInputFixMiddleware } from '../../../vendor/agent-library/defaults/middlewares/broken-tool-input-fix.middleware.ts';
import { ContextBudgetGuardMiddleware } from '../../../vendor/agent-library/defaults/middlewares/context-budget-guard.middleware.ts';
import {
  CacheStrategyMiddleware,
  CacheStrategyFactory,
  ClaudeCacheStrategy,
  OpenAIClientToolSearchMiddleware,
  ReasoningStreamFixMiddleware,
  ToolResultDocumentMiddleware,
} from '../agent/agent-library.ts';
import { formatToolResultForStorage } from '../../../vendor/agent-library/core/tool-result-format.ts';
import { createTokenEstimator } from './token-estimator.factory.ts';
import { createAgentCompactionSummarizer } from './agent-compaction-summarizer.ts';
import { log } from '../../util/logger.ts';
import type { CountedRequestObservation } from '../../../vendor/agent-library/defaults/middlewares/context-budget-guard.middleware.ts';

const OFFLOAD_THRESHOLD_CHARS = 15_000;
const PREVIEW_HEAD_LINES = 20;
const PREVIEW_TAIL_LINES = 10;
const PREVIEW_LINE_MAX_CHARS = 1000;
const MAX_SINGLE_RESULT_TOKENS = 15_000;

export type ContextManagementParams = {
  modelName: string;
  storage: AgentStorage;
  sessionKey?: string;
  /** Per-context compaction-history scope: 'main' or a per-invocation subagent value. */
  compactionScope: string;
  modelProvider: ModelProvider;
  gatewayBaseUrl: string;
  accessKey: string;
};

export type ContextManagement = {
  modelMiddlewares: KernelModelMiddleware[];
  /** undefined when offloading is disabled (no sessionKey). */
  fileFirstConfig?: FileFirstConfig;
};

/**
 * Cache strategies for the agent's model routes. Claude through the direct Anthropic API and
 * through Bedrock Messages gets explicit checkpoints at the 5-minute TTL. OpenAI routes have no
 * strategy: their explicit breakpoint is added by the provider projection.
 */
export function createAgentCacheStrategyFactory(): CacheStrategyFactory {
  return new CacheStrategyFactory({
    strategies: [
      new ClaudeCacheStrategy({
        providers: ['anthropic', 'anthropic.messages', 'bedrock.anthropic.messages'],
      }),
    ],
  });
}

/**
 * One info line per model call: the digests of the shared prompt prefix and the tool catalog, and
 * the counted input size. A digest that changes between calls of one agent explains a cache miss.
 * Never carries message content.
 */
export function logCacheObservation(observation: CountedRequestObservation): void {
  const common = observation.prefix?.commonDigest ?? 'none';
  const catalog = observation.prefix?.catalogDigest ?? 'none';
  log('info', {
    message: `[AgentCache] common=${common} catalog=${catalog} input=${observation.count.tokens}`,
    model: observation.model,
    responseId: observation.responseId,
  });
}

/**
 * Builds the middleware stack and offload config for one agent run.
 *
 * All model families share one count estimator across compaction and the final
 * guard. Unsupported routes use a local whole-request heuristic that includes
 * tool schemas and token-affecting settings.
 */
export function createContextManagement(params: ContextManagementParams): ContextManagement {
  const {
    modelName,
    storage,
    sessionKey,
    compactionScope,
    modelProvider,
    gatewayBaseUrl,
    accessKey,
  } = params;

  const plan = resolveContextPlan(modelName);
  const estimator = createTokenEstimator(modelName, { gatewayBaseUrl, accessKey });
  const offloadEnabled = Boolean(sessionKey);

  const writeToolResult = async (filePath: string, content: string): Promise<boolean> => {
    try {
      await storage.writeFile(filePath, Buffer.from(content, 'utf-8'));
      return true;
    } catch {
      return false;
    }
  };

  const compactToolResult = offloadEnabled
    ? async (toolCallId: string, _toolName: string, content: string) => {
        const storagePath = `tool-results/${toolCallId}.txt`;
        const ok = await writeToolResult(storagePath, formatToolResultForStorage(content));
        return ok ? storagePath : null;
      }
    : undefined;

  const modelMiddlewares: KernelModelMiddleware[] = [
    new InterleavedThinkingFixMiddleware(),
    new BrokenToolInputFixMiddleware(),
    new ReasoningStreamFixMiddleware(),
    new OpenAIClientToolSearchMiddleware(),
    new ToolResultDocumentMiddleware({
      maxSingleResultTokens: MAX_SINGLE_RESULT_TOKENS,
      compactToolResult,
    }),
    new CompactionMiddleware({
      maxInputTokens: plan.contextBudgetTokens,
      triggerTokens: plan.triggerTokens,
      keepRecentTokens: plan.keepRecentTokens,
      maxSingleResultTokens: MAX_SINGLE_RESULT_TOKENS,
      estimator,
      compactToolResult,
      buildCollapseSummary: createAgentCompactionSummarizer(modelProvider, {
        storage,
        sessionKey,
        compactionScope,
      }),
    }),
    new CacheStrategyMiddleware(createAgentCacheStrategyFactory()),
    new ContextBudgetGuardMiddleware({
      maxTokens: plan.contextBudgetTokens,
      safetyMargin: true,
      estimator,
      onCountedRequest: logCacheObservation,
    }),
  ];

  const fileFirstConfig: FileFirstConfig | undefined = offloadEnabled
    ? {
        offloadThreshold: OFFLOAD_THRESHOLD_CHARS,
        previewHeadLines: PREVIEW_HEAD_LINES,
        previewTailLines: PREVIEW_TAIL_LINES,
        previewLineMaxChars: PREVIEW_LINE_MAX_CHARS,
        write: writeToolResult,
      }
    : undefined;

  return { modelMiddlewares, fileFirstConfig };
}
