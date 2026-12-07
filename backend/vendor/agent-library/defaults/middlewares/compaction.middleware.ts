import { snapshotTokenCountOptions } from '../../util/prepared-token-count.ts';
import type { TokenCountObservation } from '../../util/prepared-token-count.ts';
import { markCompactionSummaryRequest } from '../../kernel/middlewares/compaction-summary-request.ts';
import type { TokenEstimationResult } from '../../util/token-estimator.ts';
import { ensureTokenCountExecution } from '../../util/memoized-token-estimator.ts';
import type { CountPurpose } from '../../util/prepared-token-count.ts';
import { isInsufficientCreditsError } from '../../types/errors.ts';
import { createHash } from 'node:crypto';
import { abortable, combineAbortSignals } from '../../util/abortable.ts';
import {
  compactionDecisionId,
  type CompactionArchive,
  type CompactionIdentity,
  type CompactionDecision,
} from '../../sessions/compaction-decision.ts';
import { buildCompactionHistoryPointer } from './compaction-history.ts';
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3GenerateResult,
  LanguageModelV3Message,
  LanguageModelV3Prompt,
} from '@ai-sdk/provider';
import type { LanguageModelMiddleware } from 'ai';
import type { ModelMessage } from '@ai-sdk/provider-utils';
import type {
  KernelModelMiddleware,
  KernelModelMiddlewareContext,
} from '../../kernel/middlewares/types.ts';
import { getAgentLogger } from '../../types/logger.ts';
import { firstPendingToolIndex } from '../../core/blocking.ts';
import { stampMessageId, readMessageId } from '../../core/agent-state.ts';
import { isRecord } from '../../util/type-guards.ts';
import type { TokenEstimator } from '../../util/token-estimator.ts';
import { HeuristicTokenEstimator } from '../../util/token-estimator.ts';
import {
  estimateMessageTokens,
  estimateToolResultPartTokens,
} from '../../util/token-estimation.ts';
import {
  collectToolResultsForStorage,
  resolveCompactions,
  clipOversizedToolResults,
  neutralizeOversizedKeptResults,
  isStoredReference,
  NEUTRALIZED_RESULT_ESTIMATE_TOKENS,
} from './tool-result-compaction.ts';
import {
  type CacheHintConfig,
  DEFAULT_CACHE_HINT_CONFIG,
  annotateCacheHints,
} from './cache-hint-annotation.ts';
import {
  hasAgentplaceType,
  getTextContent,
  isToolCallPart,
  isToolResultPart,
  isReasoningPart,
  isSystemAuthored,
  getAgentplaceMetadata,
  getToolResultString,
} from '../../kernel/utils/message-parts.ts';
import { serializeMessagesForNarrative } from './serialize-messages.ts';
import { validateCollapseSummary } from './summary-validation.ts';

const logger = getAgentLogger();

export type CollapsedPairInfo = {
  toolName: string;
  toolCallId: string;
  resultText?: string;
};

export type MirroredSummaryAdmission = {
  count: TokenEstimationResult;
  modelId: string;
  provider: string;
  maxOutputTokens: number | undefined;
};

export type CollapseSummaryContext = {
  /** One sampling on the active connection with the accepted request and a final instruction. */
  generateMirroredSummary: (options: {
    instruction: string;
    abortSignal: AbortSignal;
    beforeDispatch?: (request: MirroredSummaryAdmission) => Promise<void>;
  }) => Promise<LanguageModelV3GenerateResult>;
  serializedNarrative: string;
  abortSignal?: AbortSignal;
  previousSummary: string | null;
  collapsedPairs: CollapsedPairInfo[];
};

export class ContextCompactionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextCompactionError';
  }
}

export type CompactionOptions = {
  onTokenCount?: (observation: TokenCountObservation) => void;
  /** Optional cost-reduction cut on the first request only. Ordinary pressure policy is unchanged. */
  initialCompaction?: {
    minimumTokens: number;
    minimumReductionTokens: number;
    maximumRetainedRatio: number;
    buildSummary: (
      context: CollapseSummaryContext,
      minimumReductionTokens: number,
    ) => Promise<string>;
  };
  archiveCompaction?: (
    identity: CompactionIdentity,
    messages: ModelMessage[],
    previous: CompactionArchive | null,
    signal?: AbortSignal,
  ) => Promise<CompactionArchive>;
  maxInputTokens?: number;
  /** Activate when estimated prompt tokens >= this value. */
  triggerTokens?: number;
  /** Token budget for the kept "hot zone" after compaction. @default 30_000 */
  keepRecentTokens?: number;
  /**
   * Message-count trigger (AGE-378 follow-up, QA agent 2xyz5vl3omx8): fire
   * compaction when the non-system conversation reaches this many messages,
   * even while token pressure sits below `triggerTokens`. Scheduled sessions
   * accumulate thousands of micro-messages (~30 tokens each) that a
   * token-only trigger never sees. Optional — absent means token-only.
   */
  triggerMessages?: number;
  /**
   * Count bound for the kept region: the cut keeps at most this many recent
   * messages regardless of token budget. Applied inside the single safe cut
   * (pair-snapped) — NOT the removed post-summary `maxMessages` blind trim.
   */
  keepRecentMessages?: number;
  /**
   * Per-PART token threshold: kept tool-result parts above it are stored and
   * replaced with a re-readable pointer (clipped when storage is unavailable).
   * undefined disables neutralization.
   */
  maxSingleResultTokens?: number;
  /** Token estimator (shared with ContextBudgetGuardMiddleware). */
  estimator?: TokenEstimator;
  /** Generates the summary text for collapsed conversation narrative. */
  buildCollapseSummary?: (ctx: CollapseSummaryContext) => Promise<string> | string;
  /** Host errors that must terminate the turn instead of retaining history and retrying. */
  shouldPropagateSummaryError?: (error: unknown) => boolean;
  /** Store a tool result to external storage and return a file reference path. */
  compactToolResult?: (
    toolCallId: string,
    toolName: string,
    content: string,
  ) => Promise<string | null>;
};

const DEFAULTS = {
  keepRecentTokens: 30_000,
} as const;

const KEPT_REASONING_RECENT_COUNT = 3;
const FORCED_ESCALATION_LEVEL = 2;
const FORCED_KEPT_TOOL_RESULT_MAX_CHARS = 20_000;

export function defaultCollapseSummary(pairs: CollapsedPairInfo[]): string {
  const counts = new Map<string, number>();
  for (const p of pairs) {
    counts.set(p.toolName, (counts.get(p.toolName) ?? 0) + 1);
  }
  const summary = Array.from(counts.entries())
    .map(([name, count]) => (count > 1 ? `${name} (x${count})` : name))
    .join(', ');
  return `<system-reminder>[${pairs.length} earlier tool iterations collapsed: ${summary}]</system-reminder>`;
}

// ---------------------------------------------------------------------------
// Cut point algorithm
// ---------------------------------------------------------------------------

/**
 * System-authored messages are skipped when looking for the most recent real
 * message. Named for the property that matters here — a user-authored injected
 * message (a steer) IS a real message and must not be skipped.
 */
function isInjectedMessage(msg: LanguageModelV3Message | ModelMessage): boolean {
  return isSystemAuthored(msg);
}

function boundaryFingerprint(msg: LanguageModelV3Message): string {
  try {
    return (JSON.stringify(msg.content) ?? '').slice(0, 128);
  } catch {
    return '';
  }
}

/**
 * The summary a new cut extends.
 *
 * A re-cut's memo summary outranks anything found in the conversation. This
 * middleware synthesizes summary messages and never writes them back, so the
 * only summary present in `collapsedRegion` is a PERSISTED one from an earlier
 * turn — older than what the current turn has already accumulated in its memo.
 * Reading the conversation first restarts the chain from that stale text on
 * every re-cut, silently dropping every link the turn built.
 */
function resolvePreviousSummary(
  recutSummary: string | null,
  collapsedRegion: readonly LanguageModelV3Message[],
  loadedSummary: string | null,
): string | null {
  if (recutSummary !== null) {
    return recutSummary;
  }
  for (const msg of collapsedRegion) {
    if (hasAgentplaceType(msg, 'compaction-summary')) {
      return getTextContent(msg) || loadedSummary;
    }
  }
  return loadedSummary;
}

/**
 * Message size as the model will actually receive it: tool-result parts that
 * neutralization will replace with a pointer count at the pointer's size, so
 * one oversized result cannot consume the whole keep budget and degenerate
 * the kept window.
 */
function effectiveMessageTokens(
  msg: LanguageModelV3Message | ModelMessage,
  model: string | undefined,
  resultCap: number | undefined,
  nativeToolNames: ReadonlySet<string>,
): number {
  const full = estimateMessageTokens(msg, model);
  if (resultCap == null || msg.role !== 'tool' || !Array.isArray(msg.content)) {
    return full;
  }

  let reduction = 0;
  for (const part of msg.content) {
    if (!isToolResultPart(part) || nativeToolNames.has(part.toolName)) {
      continue;
    }
    if (isStoredReference(part.output)) {
      continue;
    }
    if (getToolResultString(part.output) == null) {
      continue;
    }

    const partTokens = estimateToolResultPartTokens(part.output, model);
    if (partTokens > resultCap && partTokens > NEUTRALIZED_RESULT_ESTIMATE_TOKENS) {
      reduction += partTokens - NEUTRALIZED_RESULT_ESTIMATE_TOKENS;
    }
  }
  return Math.max(full - reduction, 0);
}

/**
 * Walk backwards from the end, accumulating token estimates.
 * Returns the index of the first message to KEEP in the conversation array
 * (everything before this index is collapsed).
 */
function findCutPoint(
  conversation: (LanguageModelV3Message | ModelMessage)[],
  keepRecentTokens: number,
  model: string | undefined,
  resultCap: number | undefined,
  keepRecentMessages: number | undefined,
  nativeToolNames: ReadonlySet<string>,
): number {
  let accumulated = 0;
  let freshestToolSeen = false;

  for (let i = conversation.length - 1; i >= 0; i--) {
    const msg = conversation[i];
    let cap = resultCap;
    // The freshest tool result is never neutralized — count it at real size.
    if (msg.role === 'tool' && !freshestToolSeen) {
      freshestToolSeen = true;
      cap = undefined;
    }
    accumulated += effectiveMessageTokens(msg, model, cap, nativeToolNames);

    const keptCount = conversation.length - i;
    if (
      accumulated >= keepRecentTokens ||
      (keepRecentMessages != null && keptCount >= keepRecentMessages)
    ) {
      return i === 0 ? 0 : snapToValidCutPoint(conversation, i);
    }
  }

  // Entire conversation fits in budget — no compaction needed
  return 0;
}

/**
 * Snap a raw cut index to a pair-safe boundary: prefer scanning forward
 * (keeps less than budget), fall back to scanning backward (keeps slightly
 * more), and only return 0 ("compact nothing") when no boundary exists.
 */
function snapToValidCutPoint(
  messages: (LanguageModelV3Message | ModelMessage)[],
  nearIdx: number,
): number {
  for (let i = nearIdx; i < messages.length; i++) {
    if (isValidCutPoint(messages, i)) {
      return clampCutToPendingBoundary(messages, i);
    }
  }
  for (let i = nearIdx - 1; i > 0; i--) {
    if (isValidCutPoint(messages, i)) {
      return clampCutToPendingBoundary(messages, i);
    }
  }

  // Fallback: keep everything
  return 0;
}

/**
 * Never collapse past an unanswered blocking call.
 *
 * A `SelectOption`-style tool writes a placeholder tool result and pauses. The
 * user's answer is applied later by `applyResumeToolResults`, which finds the
 * call by scanning history for the pending marker — so if compaction collapses
 * the placeholder first (this middleware writes back via `replaceKernelHistory`,
 * so the collapse reaches stored truth), the resume finds nothing, reports
 * `hadPending: false`, and the answer is dropped with no error and no retry.
 *
 * An unanswered question is live context, not history. Cost of the rule: a
 * session parked on a blocking call pins the cut and cannot compact past it
 * until the call resolves or expires — deliberate, and preferable to silently
 * losing what the user chose.
 */
function clampCutToPendingBoundary(
  messages: (LanguageModelV3Message | ModelMessage)[],
  cutIdx: number,
): number {
  const pendingIdx = firstPendingToolIndex(messages);
  if (pendingIdx < 0 || cutIdx <= pendingIdx) {
    return cutIdx;
  }
  for (let i = pendingIdx; i > 0; i--) {
    if (isValidCutPoint(messages, i)) {
      return i;
    }
  }
  return 0;
}

/**
 * Whether a cut may land on `idx`. The first kept message must not be a tool result, the only orphan
 * shape Bedrock rejects (parallel calls are atomic, all results in one tool message), and it must be
 * a stored message. History repair adds projection-only user messages, such as the continuation
 * separator between adjacent responses of a legacy session; a boundary on one of them names nothing
 * in the log, so the snapshot would fall back to the full history and undo the compaction.
 */
function isValidCutPoint(
  messages: (LanguageModelV3Message | ModelMessage)[],
  idx: number,
): boolean {
  return messages[idx].role !== 'tool' && !isProjectionOnly(messages[idx]);
}

/** An injected message without an assigned id exists only in the prompt, never in stored history. */
function isProjectionOnly(message: LanguageModelV3Message | ModelMessage): boolean {
  const meta = getAgentplaceMetadata(message);
  return meta?.injected === true && typeof meta.mid !== 'string';
}

/**
 * Assigned id of a message, stamping one if it has none.
 *
 * The boundary must be resolvable, not best-effort. A message that entered the
 * session outside the stamping path — a seeded or imported history — would leave
 * the boundary null, and the snapshot then falls back to the FULL history,
 * silently undoing the compaction on the next turn.
 */
function ensureMid(message: ModelMessage | undefined): string | null {
  if (!message) {
    return null;
  }
  stampMessageId(message);
  const providerOptions = (message as { providerOptions?: unknown }).providerOptions;
  if (!isRecord(providerOptions)) {
    return null;
  }
  const agentplace = providerOptions['agentplace'];
  if (!isRecord(agentplace)) {
    return null;
  }
  const mid = agentplace['mid'];
  return typeof mid === 'string' ? mid : null;
}

const NO_UNSAVED_MESSAGE_IDS: ReadonlySet<string> = new Set();

function durableMessageIds(messages: ModelMessage[], unsaved: ReadonlySet<string>): string[] {
  return messages.map(readMessageId).filter((id): id is string => id !== null && !unsaved.has(id));
}

type CutDurability = {
  unsaved: ReadonlySet<string>;
  /** When set, a cut must name one of these saved canonical message IDs. */
  canonical?: ReadonlySet<string>;
  /**
   * Lets a message with no ID qualify. Only the non-archived counted search admits one, because
   * its boundary step resolves such a message against canonical history by content.
   */
  admitUnidentified?: true;
};

/**
 * Whether a compaction cut may land on `index`: pair-safe, before any unanswered blocking call,
 * and on a durable message, one with an ID the run has not reported unsaved.
 */
function isDurableCutPoint(
  conversation: LanguageModelV3Message[],
  index: number,
  { unsaved, canonical, admitUnidentified }: CutDurability,
): boolean {
  const mid = conversation[index]?.providerOptions?.agentplace?.mid;
  const durable =
    typeof mid === 'string'
      ? !unsaved.has(mid) && (canonical === undefined || canonical.has(mid))
      : admitUnidentified === true;
  return (
    durable &&
    isValidCutPoint(conversation, index) &&
    clampCutToPendingBoundary(conversation, index) === index
  );
}

function findSavedCutAtOrBefore(
  conversation: LanguageModelV3Message[],
  cutIdx: number,
  floor: number,
  durability: CutDurability,
): number | null {
  for (let i = cutIdx; i > floor; i--) {
    if (isDurableCutPoint(conversation, i, durability)) {
      return i;
    }
  }
  return null;
}

function findLastRealUserIndex(conversation: (LanguageModelV3Message | ModelMessage)[]): number {
  for (let i = conversation.length - 1; i >= 0; i--) {
    if (conversation[i].role === 'user' && !isInjectedMessage(conversation[i])) {
      return i;
    }
  }
  return -1;
}

/**
 * Double-compaction guard: skip when nothing but system-authored notes follows the previous
 * compaction summary (nothing new to summarize). The summary is itself system-authored, so it is
 * recognised before the authorship skip; skipping it first made this guard unreachable and let a
 * summary-plus-reminder tail be summarized again.
 */
function shouldSkipCompaction(conversation: LanguageModelV3Message[]): boolean {
  for (let i = conversation.length - 1; i >= 0; i--) {
    const msg = conversation[i];
    if (hasAgentplaceType(msg, 'compaction-summary')) {
      return true;
    }
    if (!isInjectedMessage(msg)) {
      return false;
    }
  }
  return false;
}

/**
 * Truncate reasoning/thinking blocks in older kept messages.
 * Keeps full reasoning in the most recent `recentCount` assistant messages.
 * Older assistant messages get reasoning truncated to `maxChars`.
 */
/**
 * Drops reasoning from kept messages older than `recentCount` assistant turns.
 *
 * Drops rather than shortens. A reasoning part carries an opaque provider signature computed over
 * its exact text, so a shortened part is not a smaller version of the original — it is one whose
 * signature no longer matches, which providers reject or ignore. Shortening also keeps paying for
 * a fragment the model cannot use, where dropping is free and is what providers document as
 * allowed outside a tool-use turn.
 *
 * A message whose only content is reasoning is left untouched: removing its last part would leave
 * an empty message and break the tool-call pairing around it.
 */
function dropReasoningInOlderKeptMessages<T extends LanguageModelV3Message | ModelMessage>(
  messages: T[],
  recentCount: number,
): T[] {
  let assistantCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      assistantCount++;
    }
  }

  if (assistantCount <= recentCount) {
    return messages;
  }

  let seen = 0;
  const result: T[] = [];

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === 'assistant') {
      seen++;
      if (seen > recentCount && Array.isArray(msg.content)) {
        const withoutReasoning = msg.content.filter((part: unknown) => !isReasoningPart(part));
        if (withoutReasoning.length > 0 && withoutReasoning.length !== msg.content.length) {
          result.unshift({ ...msg, content: withoutReasoning } as T);
          continue;
        }
      }
    }
    result.unshift(msg);
  }

  return result;
}

// ---------------------------------------------------------------------------
// CompactionMiddleware
// ---------------------------------------------------------------------------

/** Projects a counted, pair-safe history suffix after summary, archive and durable checkpoint
 * acknowledgement. The canonical log is retained. Failed candidates keep the accepted projection
 * or stop recoverably when there is no safe request budget left.
 */
export class CompactionMiddleware implements KernelModelMiddleware {
  #opts: Required<Pick<CompactionOptions, 'keepRecentTokens'>> & CompactionOptions;
  readonly #initialRequests = new WeakSet<KernelModelMiddlewareContext['state']>();

  constructor(options: CompactionOptions = {}) {
    this.#opts = {
      ...options,
      keepRecentTokens: options.keepRecentTokens ?? DEFAULTS.keepRecentTokens,
    };
  }

  create(ctx: KernelModelMiddlewareContext): LanguageModelMiddleware {
    const {
      triggerTokens,
      triggerMessages,
      keepRecentTokens,
      keepRecentMessages,
      maxSingleResultTokens,
      estimator: injectedEstimator,
    } = this.#opts;

    const buildSummary: (ctx: CollapseSummaryContext) => Promise<string> | string =
      this.#opts.buildCollapseSummary ?? ((c) => defaultCollapseSummary(c.collapsedPairs));
    const rawCompactCallback: NonNullable<CompactionOptions['compactToolResult']> =
      this.#opts.compactToolResult ?? (async () => null);
    // Digest-only consumers (no real summarizer) get no carrier for the user's
    // instruction — never cut past their last real user message.
    const clampToLastUser = this.#opts.buildCollapseSummary == null;

    const estimator = ensureTokenCountExecution(injectedEstimator ?? new HeuristicTokenEstimator());

    const cacheHintConfig: CacheHintConfig = {
      ...DEFAULT_CACHE_HINT_CONFIG,
    };

    // Per-stream state: the create() closure lives exactly one kernel turn.
    // memo pins the first successful cut so later steps reuse the summary
    // instead of re-running the summarizer on every over-trigger step.
    const pointerCache = new Map<string, string>();
    let memo: {
      cutIdx: number;
      firstKeptMid: string | null;
      boundaryRole: string;
      boundaryFingerprint: string;
      summaryMessage: LanguageModelV3Message;
      /** Kept-region length at firing — the finalization frontier (AGE-379). */
      finalizeFrontier: number;
    } | null = null;

    return {
      specificationVersion: 'v3',
      transformParams: async ({ params, model }) => {
        const initial = this.#initialRequests.has(ctx.state)
          ? undefined
          : this.#opts.initialCompaction;
        this.#initialRequests.add(ctx.state);
        const opts = {
          ...params,
          abortSignal: combineAbortSignals(ctx.abortSignal, params.abortSignal),
        };
        opts.abortSignal?.throwIfAborted();
        // Native tool results carry provider replay schemas; text pointers invalidate their protocol.
        const nativeToolNames = new Set(
          opts.tools?.filter((tool) => tool.type === 'provider').map((tool) => tool.name),
        );
        const compactCallback: typeof rawCompactCallback = async (...args) => {
          const signal = AbortSignal.any([
            AbortSignal.timeout(10_000),
            ...(opts.abortSignal ? [opts.abortSignal] : []),
          ]);
          return abortable(
            Promise.resolve().then(() => rawCompactCallback(...args)),
            signal,
          );
        };
        const escalation = ctx.state.getTruncationEscalationLevel?.() ?? 0;
        const forced = escalation >= FORCED_ESCALATION_LEVEL;

        // Always annotate cache hints
        annotateCacheHints(opts.prompt, cacheHintConfig);

        if (triggerTokens == null && triggerMessages == null && escalation === 0 && !initial) {
          return opts;
        }

        const modelId = ctx.state.getModelId?.() ?? undefined;
        const provider = ctx.state.getProvider?.() ?? undefined;
        let pressure: number | undefined;
        let estimationSource: string | undefined;
        const initialEligible = () =>
          initial !== undefined &&
          escalation === 0 &&
          (estimationSource === 'api' || estimationSource === 'api-surrogate') &&
          pressure !== undefined &&
          pressure >= initial.minimumTokens;
        const countContext = {
          responseId: ctx.state.getResponseId(),
          stepIndex: ctx.state.getModelCallsCount(),
          model: modelId,
          provider,
        };
        const count = (prompt: LanguageModelV3Prompt, purpose: CountPurpose = 'candidate') =>
          estimator.estimate(
            { ...opts, prompt },
            modelId,
            provider,
            ctx.state.getTokenCountScope(),
            {
              purpose,
              onObservation: (event) => this.#opts.onTokenCount?.({ ...event, ...countContext }),
            },
          );

        // Separate system messages from conversation
        const systemMsgs: LanguageModelV3Message[] = [];
        const conversation: LanguageModelV3Message[] = [];
        for (const msg of opts.prompt) {
          if (msg.role === 'system') {
            systemMsgs.push(msg as LanguageModelV3Message);
          } else {
            conversation.push(msg as LanguageModelV3Message);
          }
        }

        // Double-compaction guard
        if (shouldSkipCompaction(conversation)) {
          return opts;
        }

        // For overflow recovery, halve the budget
        const effectiveBudget =
          escalation > 0 ? Math.floor(keepRecentTokens / 2) : keepRecentTokens;

        const finalizeKept = async (kept: LanguageModelV3Message[]) => {
          let trimmed = dropReasoningInOlderKeptMessages(kept, KEPT_REASONING_RECENT_COUNT);
          let neutralizedCount = 0;
          if (maxSingleResultTokens != null) {
            const neutralized = await neutralizeOversizedKeptResults(
              trimmed,
              maxSingleResultTokens,
              modelId,
              compactCallback,
              pointerCache,
              nativeToolNames,
            );
            trimmed = neutralized.messages;
            neutralizedCount = neutralized.neutralizedCount;
          }
          if (forced) {
            trimmed = clipOversizedToolResults(
              trimmed,
              FORCED_KEPT_TOOL_RESULT_MAX_CHARS,
              nativeToolNames,
            );
          }
          return { trimmed, neutralizedCount };
        };

        /**
         * Set when the memo's own projection has outgrown the trigger and a
         * re-cut is warranted.
         *
         * `fallbackPrompt` is returned unchanged when the recomputed cut fails to
         * advance past `previousCutIdx`: nothing new can be collapsed there, so
         * re-summarizing would buy no reduction while spending a summarizer call
         * every step, which is the AGE-365 defect.
         *
         * `previousSummary` carries the memo's summary into the next one. On a
         * re-cut the earlier summary exists only in the memo — this middleware
         * synthesizes the summary message and never writes it back — so without
         * it the turn's second cut summarizes from scratch and silently drops
         * everything the first one carried.
         */
        let recut: {
          fallbackPrompt: LanguageModelV3Message[];
          previousCutIdx: number;
          previousSummary: string | null;
        } | null = null;

        const loaded = ctx.state.getCompactionDecision();
        if (memo === null && loaded) {
          const index = conversation.findIndex(
            (message) => message.providerOptions?.agentplace?.mid === loaded.firstKeptMid,
          );
          const frontier = conversation.findIndex(
            (message) => message.providerOptions?.agentplace?.mid === loaded.finalizeThroughMid,
          );
          if (index >= 0 && frontier >= index) {
            memo = {
              cutIdx: index,
              firstKeptMid: loaded.firstKeptMid,
              boundaryRole: '',
              boundaryFingerprint: '',
              summaryMessage: {
                role: 'user',
                content: [{ type: 'text', text: loaded.summary }],
                providerOptions: {
                  agentplace: {
                    injected: true,
                    authored: 'system',
                    type: 'compaction-summary',
                    keptMessageCount: frontier - index + 1,
                  },
                },
              },
              finalizeFrontier: frontier - index + 1,
            };
          }
        }

        if (memo !== null) {
          const boundary = conversation[memo.cutIdx - 1];
          const boundaryValid =
            conversation.length > memo.cutIdx &&
            (memo.firstKeptMid !== null
              ? conversation[memo.cutIdx]?.providerOptions?.agentplace?.mid === memo.firstKeptMid
              : boundary != null &&
                boundary.role === memo.boundaryRole &&
                boundaryFingerprint(boundary) === memo.boundaryFingerprint);

          if (boundaryValid) {
            const keptRegion = conversation.slice(memo.cutIdx);
            // Frozen kept-tail (AGE-379): finalize only the at-firing prefix,
            // with windows computed over that prefix alone — running
            // finalizeKept on it reproduces the firing-time bytes by
            // determinism. Post-frontier messages skip the two end-anchored
            // churn mechanisms (reasoning truncation, neutralization); the
            // forced clip is per-message pure and still applies everywhere.
            const frozen = keptRegion.slice(0, memo.finalizeFrontier);
            const postFrontier = keptRegion.slice(memo.finalizeFrontier);
            const { trimmed: frozenTrimmed } = await finalizeKept(frozen);
            const postTail = forced
              ? clipOversizedToolResults(
                  postFrontier,
                  FORCED_KEPT_TOOL_RESULT_MAX_CHARS,
                  nativeToolNames,
                )
              : postFrontier;
            const reusedPrompt: LanguageModelV3Message[] = [
              ...systemMsgs,
              memo.summaryMessage,
              ...frozenTrimmed,
              ...postTail,
            ];
            annotateCacheHints(reusedPrompt as LanguageModelV3Prompt, cacheHintConfig);

            const projected = await count(reusedPrompt, 'final');
            pressure = projected.tokens;
            estimationSource = projected.source;
            const projectedTokens = projected.tokens;
            if (
              escalation === 0 &&
              (triggerTokens == null ||
                projectedTokens < triggerTokens ||
                keepRecentTokens >= triggerTokens) &&
              (triggerMessages == null || keptRegion.length < triggerMessages) &&
              !initialEligible()
            ) {
              logger.info('[Compaction] Reused within-stream summary', {
                cutIdx: memo.cutIdx,
                keptMessages: keptRegion.length,
              });
              return { ...opts, prompt: reusedPrompt as LanguageModelV3Prompt };
            }

            logger.info('[Compaction] Evaluating another cut', {
              cutIdx: memo.cutIdx,
              keptMessages: keptRegion.length,
              projectedTokens,
              triggerTokens,
            });
            recut = {
              fallbackPrompt: reusedPrompt,
              previousCutIdx: memo.cutIdx,
              previousSummary: getTextContent(memo.summaryMessage) || null,
            };
          } else {
            memo = null;
          }
        }

        if (pressure === undefined) {
          const initial = await count(opts.prompt, 'trigger');
          pressure = initial.tokens;
          estimationSource = initial.source;
        }
        const overTokenTrigger = triggerTokens != null && pressure >= triggerTokens;
        const overMessageTrigger =
          triggerMessages != null && conversation.length >= triggerMessages;
        const initialCut = !overTokenTrigger && !overMessageTrigger && initialEligible();
        const requiredReduction =
          initialCut && initial
            ? Math.max(
                initial.minimumReductionTokens,
                Math.ceil(pressure * (1 - initial.maximumRetainedRatio)),
              )
            : 0;
        if (escalation === 0 && !overTokenTrigger && !overMessageTrigger && !initialCut) {
          return opts;
        }
        if (this.#opts.maxInputTokens != null) {
          const fixed = await count([
            ...systemMsgs,
            { role: 'user', content: [{ type: 'text', text: 'Continue.' }] },
          ]);
          const allowance = Math.max(1_024, Math.ceil(fixed.tokens * 0.01));
          if (fixed.tokens + allowance > this.#opts.maxInputTokens) {
            throw new ContextCompactionError(
              'Fixed instructions and tool definitions exceed the safe input allowance. Reduce the configured tools or instructions before continuing.',
            );
          }
        }
        const fallbackPrompt = recut?.fallbackPrompt ?? opts.prompt;
        const hardPressure =
          forced || (this.#opts.maxInputTokens != null && pressure >= this.#opts.maxInputTokens);
        const defer = (reason: string): LanguageModelV3CallOptions => {
          if (initialCut) logger.info('[Compaction] Initial cut skipped', { reason, pressure });
          if (hardPressure) {
            throw new ContextCompactionError(reason);
          }
          return { ...opts, prompt: fallbackPrompt };
        };
        if (
          this.#opts.buildCollapseSummary &&
          !ctx.state.canAttemptCompaction(pressure, escalation)
        ) {
          return defer('Context compaction could not safely preserve this conversation.');
        }

        const unsaved =
          ctx.compactionHost?.kind === 'durable'
            ? await ctx.compactionHost.unsavedMessageIds()
            : NO_UNSAVED_MESSAGE_IDS;

        // Find cut point
        let cutIdx = findCutPoint(
          conversation,
          effectiveBudget,
          modelId,
          maxSingleResultTokens,
          keepRecentMessages,
          nativeToolNames,
        );

        const durableCanonicalIds = this.#opts.archiveCompaction
          ? new Set(durableMessageIds(ctx.state.getConversationHistory(), unsaved))
          : undefined;

        if (estimationSource === 'api' || estimationSource === 'api-surrogate') {
          const durability: CutDurability = durableCanonicalIds
            ? { unsaved, canonical: durableCanonicalIds }
            : { unsaved, admitUnidentified: true };
          const legal = conversation
            .map((_message, index) => index)
            .filter(
              (index) =>
                index > (recut?.previousCutIdx ?? 0) &&
                isDurableCutPoint(conversation, index, durability) &&
                (!(clampToLastUser || initialCut) || index <= findLastRealUserIndex(conversation)),
            );
          const anchor: LanguageModelV3Message = {
            role: 'user',
            content: [{ type: 'text', text: 'Continue.' }],
          };
          const fixed = await count([...systemMsgs, anchor]);
          let low = 0;
          let high = legal.length - 1;
          let best: number | undefined;
          let trials = 0;
          while (low <= high && trials < 6) {
            const selected = trials === 0 ? high : Math.floor((low + high) / 2);
            const index = legal[selected];
            const candidate = await finalizeKept(conversation.slice(index));
            const counted = await count([...systemMsgs, ...candidate.trimmed]);
            trials++;
            if (counted.source !== 'api' && counted.source !== 'api-surrogate') {
              break;
            }
            if (counted.tokens - fixed.tokens <= effectiveBudget) {
              best = index;
              high = selected - 1;
            } else if (trials === 1) {
              best = index;
              break;
            } else {
              low = selected + 1;
            }
          }
          if (best !== undefined) {
            cutIdx = best;
          }
        }

        if (clampToLastUser || initialCut) {
          const lastUserIdx = findLastRealUserIndex(conversation);
          if (lastUserIdx >= 0 && cutIdx > lastUserIdx) {
            cutIdx = lastUserIdx;
          }
        }

        if (unsaved.size > 0 && cutIdx > 0) {
          const savedCut = findSavedCutAtOrBefore(
            conversation,
            cutIdx,
            recut?.previousCutIdx ?? 0,
            durableCanonicalIds ? { unsaved, canonical: durableCanonicalIds } : { unsaved },
          );
          if (savedCut === null) {
            return defer('Canonical compaction boundary is unavailable.');
          }
          cutIdx = savedCut;
        }

        if (recut !== null && cutIdx <= recut.previousCutIdx) {
          return { ...opts, prompt: recut.fallbackPrompt as LanguageModelV3Prompt };
        }

        // Nothing to collapse
        if (cutIdx === 0) {
          return opts;
        }

        const canonical = ctx.state
          .getConversationHistory()
          .filter((message) => message.role !== 'system');
        let boundaryMid = conversation[cutIdx]?.providerOptions?.agentplace?.mid;
        if (boundaryMid == null && !this.#opts.archiveCompaction) {
          const rendered = conversation[cutIdx];
          const matching = canonical.filter(
            (message) =>
              message.role === rendered?.role &&
              JSON.stringify(message.content) === JSON.stringify(rendered.content),
          );
          if (matching.length === 1) {
            boundaryMid = ensureMid(matching[0]);
          }
        }
        const canonicalCut = canonical.findIndex(
          (message) => readMessageId(message) === boundaryMid,
        );
        const prior = ctx.state.getCompactionDecision();
        const retiredStart = prior
          ? Math.max(
              0,
              canonical.findIndex((message) => readMessageId(message) === prior.firstKeptMid),
            )
          : 0;
        const canonicalRetired = canonical.slice(retiredStart, canonicalCut);
        const collapsedRegion = conversation.slice(recut?.previousCutIdx ?? 0, cutIdx);
        const keptRegion = conversation.slice(cutIdx);
        let identity: CompactionIdentity | undefined;
        if (this.#opts.archiveCompaction) {
          const retired = durableMessageIds(canonicalRetired, unsaved);
          const first = retired[0];
          const last = retired.at(-1);
          const frontier = durableMessageIds(
            canonical.slice(Math.max(canonicalCut, 0)),
            unsaved,
          ).at(-1);
          if (
            first === undefined ||
            last === undefined ||
            frontier === undefined ||
            typeof boundaryMid !== 'string' ||
            canonicalCut <= retiredStart
          ) {
            return defer('Canonical compaction boundary is unavailable.');
          }
          const previousDigest =
            prior?.decisionId ??
            (ctx.state.getLoadedCompactionSummary()
              ? createHash('sha256').update(ctx.state.getLoadedCompactionSummary()!).digest('hex')
              : null);
          identity = {
            version: 1,
            decisionId: compactionDecisionId(
              ctx.compactionHost?.kind === 'durable'
                ? ctx.compactionHost.sessionId
                : (ctx.state.getResponseId() ?? 'ephemeral'),
              previousDigest,
              first,
              last,
              boundaryMid,
              frontier,
            ),
            previousDecisionId: prior?.decisionId ?? null,
            firstRetiredMid: first,
            lastRetiredMid: last,
            firstKeptMid: boundaryMid,
            finalizeThroughMid: frontier,
            projectionPolicyVersion: 1,
          };
        }

        const previousSummary = resolvePreviousSummary(
          recut?.previousSummary ?? null,
          collapsedRegion,
          ctx.state.getLoadedCompactionSummary?.() ?? null,
        );

        // Stage A: store tool results in collapsed region
        const pending = this.#opts.archiveCompaction
          ? []
          : collectToolResultsForStorage(collapsedRegion, 0, collapsedRegion.length);
        const { messages: storedRegion, failedCount } = await resolveCompactions(
          [...collapsedRegion],
          pending,
          compactCallback,
        );

        if (this.#opts.compactToolResult && failedCount > 0) {
          return defer('Tool-result storage failed; retaining the previous context.');
        }

        // Build CollapsedPairInfo metadata
        const collapsedPairs: CollapsedPairInfo[] = [];
        for (let i = 0; i < storedRegion.length - 1; i++) {
          if (storedRegion[i].role === 'assistant' && storedRegion[i + 1].role === 'tool') {
            const parts: unknown[] = Array.isArray(storedRegion[i].content)
              ? (storedRegion[i].content as unknown[])
              : [];
            const callPart = parts.find(isToolCallPart);
            collapsedPairs.push({
              toolName: callPart?.toolName ?? 'unknown',
              toolCallId: callPart?.toolCallId ?? 'unknown',
            });
          }
        }

        // Stage B: serialize narrative and summarize
        const messagesForNarrative = collapsedRegion.filter(
          (m) => !hasAgentplaceType(m, 'compaction-summary'),
        );
        const serializedNarrative = serializeMessagesForNarrative(messagesForNarrative);

        const { trimmed: trimmedKept, neutralizedCount } = await finalizeKept(keptRegion);
        if (initialCut) {
          const keptCount = await count([...systemMsgs, ...trimmedKept]);
          if (
            (keptCount.source !== 'api' && keptCount.source !== 'api-surrogate') ||
            pressure - keptCount.tokens < requiredReduction
          ) {
            return defer('Initial compaction would not reduce the request enough.');
          }
        }

        let summaryText: string;
        let archive: CompactionArchive | undefined;
        try {
          const archiveTask =
            identity && this.#opts.archiveCompaction
              ? this.#opts.archiveCompaction(
                  identity,
                  canonicalRetired,
                  prior?.archive ?? null,
                  opts.abortSignal,
                )
              : Promise.resolve(undefined);
          const summarize =
            initialCut && initial
              ? (context: CollapseSummaryContext) =>
                  initial.buildSummary(context, requiredReduction)
              : buildSummary;
          const resumeWatchdog = ctx.pauseFirstContentTimeout?.();
          const [text, stored] = await Promise.all([
            abortable(
              Promise.resolve().then(() =>
                summarize({
                  generateMirroredSummary: async ({ instruction, abortSignal, beforeDispatch }) => {
                    const signal = combineAbortSignals(opts.abortSignal, abortSignal);
                    const request = snapshotTokenCountOptions({
                      ...opts,
                      prompt: fallbackPrompt,
                      abortSignal: signal,
                    });
                    request.prompt.push({
                      role: 'user',
                      content: [{ type: 'text', text: instruction }],
                    });
                    const identity = { modelId: model.modelId, provider: model.provider };
                    const estimated = await abortable(
                      estimator.estimate(
                        request,
                        model.modelId,
                        model.provider,
                        ctx.state.getTokenCountScope(),
                        {
                          purpose: 'summary',
                          onObservation: (event) =>
                            this.#opts.onTokenCount?.({
                              ...event,
                              ...countContext,
                              model: model.modelId,
                              provider: model.provider,
                            }),
                        },
                      ),
                      signal,
                    );
                    const margin = Math.max(1_024, Math.ceil(estimated.tokens * 0.01));
                    if (
                      this.#opts.maxInputTokens != null &&
                      estimated.tokens + margin > this.#opts.maxInputTokens
                    ) {
                      throw new Error('Mirrored summary input exceeds safe allowance');
                    }
                    await abortable(
                      Promise.resolve().then(() =>
                        beforeDispatch?.({
                          count: estimated,
                          ...identity,
                          maxOutputTokens: request.maxOutputTokens,
                        }),
                      ),
                      signal,
                    );
                    const result = await abortable(
                      () =>
                        Promise.resolve(
                          model.doGenerate(markCompactionSummaryRequest(request, identity)),
                        ),
                      signal,
                    );
                    logger.info('[Compaction] Mirrored summary completed', {
                      ...identity,
                      finishReason: result.finishReason.unified,
                    });
                    return result;
                  },
                  serializedNarrative,
                  previousSummary,
                  collapsedPairs,
                  abortSignal: opts.abortSignal,
                }),
              ),
              opts.abortSignal,
            ),
            archiveTask,
          ]).finally(() => resumeWatchdog?.());
          opts.abortSignal?.throwIfAborted();
          const verdict = validateCollapseSummary(text);
          if (verdict.ok === false) {
            throw new Error(`Invalid compaction summary: ${verdict.reason}`);
          }
          archive = stored;
          summaryText = text;
          if (archive) {
            const pointer = buildCompactionHistoryPointer(
              archive.path.slice(0, archive.path.lastIndexOf('/')),
              archive.path,
            );
            summaryText = `${text.replace(/<\/compaction-summary>\s*$/, '')}\n\n${pointer}\n</compaction-summary>`;
          }
        } catch (error) {
          opts.abortSignal?.throwIfAborted();
          if (
            isInsufficientCreditsError(error) ||
            this.#opts.shouldPropagateSummaryError?.(error)
          ) {
            throw error;
          }
          if (!initialCut) ctx.state.recordCompactionFailure(pressure, escalation);
          logger.warn('[Compaction] Candidate rejected; retaining accepted history', {
            error: error instanceof Error ? error.message : String(error),
          });
          return defer('Context compaction failed; the conversation remains recoverable.');
        }

        // Build summary message with metadata
        const summaryMessage: LanguageModelV3Message = {
          role: 'user',
          content: [{ type: 'text', text: summaryText }],
          providerOptions: {
            agentplace: {
              injected: true,
              authored: 'system',
              type: 'compaction-summary',
              keptMessageCount: keptRegion.length,
            },
          },
        };

        const finalPrompt: LanguageModelV3Message[] = [
          ...systemMsgs,
          summaryMessage,
          ...trimmedKept,
        ];

        annotateCacheHints(finalPrompt as LanguageModelV3Prompt, cacheHintConfig);

        const finalCount = await count(finalPrompt, 'final');
        if (
          initialCut &&
          ((finalCount.source !== 'api' && finalCount.source !== 'api-surrogate') ||
            pressure - finalCount.tokens < requiredReduction)
        ) {
          return defer('Initial compaction did not meet its counted reduction budget.');
        }
        if (
          this.#opts.maxInputTokens != null &&
          finalCount.tokens + Math.max(1_024, Math.ceil(finalCount.tokens * 0.01)) >
            this.#opts.maxInputTokens
        ) {
          if (!initialCut) ctx.state.recordCompactionFailure(pressure, escalation);
          return defer('Compacted request still exceeds the safe input allowance.');
        }
        let acknowledged = true;
        if (identity && archive) {
          const decision: CompactionDecision = { ...identity, archive, summary: summaryText };
          if (ctx.compactionHost?.kind === 'durable') {
            const signal = AbortSignal.any([
              AbortSignal.timeout(10_000),
              ...(opts.abortSignal ? [opts.abortSignal] : []),
            ]);
            try {
              await abortable(ctx.compactionHost.commitDecision(decision, signal), signal);
            } catch (error) {
              opts.abortSignal?.throwIfAborted();
              const failure = {
                sessionId: ctx.compactionHost.sessionId,
                decisionId: decision.decisionId,
                error: error instanceof Error ? error.message : String(error),
              };
              if (!hardPressure) {
                if (!initialCut) ctx.state.recordCompactionFailure(pressure, escalation);
                logger.warn('[Compaction] Checkpoint not acknowledged; retaining history', failure);
                return defer('Compaction checkpoint was not acknowledged.');
              }
              logger.error(
                '[Compaction] Checkpoint not acknowledged; compacting this run only',
                failure,
              );
              acknowledged = false;
            }
          }
          opts.abortSignal?.throwIfAborted();
          if (acknowledged) {
            ctx.state.setCompactionDecision(decision);
          }
        } else if (canonicalCut > 0 && typeof boundaryMid === 'string') {
          ctx.state.setCompactionBoundaryMid(boundaryMid);
          ctx.state.setCompactionSummary(summaryText);
        }
        logger.info('[Compaction] Applied', {
          policy: initialCut ? 'initial-cost-reduction' : 'context-pressure',
          inputTokensBefore: pressure,
          inputTokensAfter: finalCount.tokens,
          countSource: finalCount.source,
          escalation,
          collapsedMessages: collapsedRegion.length,
          keptMessages: keptRegion.length,
          storedResults: pending.length,
          neutralizedResults: neutralizedCount,
        });

        if (acknowledged) {
          ctx.state.setCompactionOccurred(true);
        }

        const promptBoundary = conversation[cutIdx - 1];
        if (promptBoundary != null) {
          memo = {
            cutIdx,
            firstKeptMid: typeof boundaryMid === 'string' ? boundaryMid : null,
            boundaryRole: promptBoundary.role,
            boundaryFingerprint: boundaryFingerprint(promptBoundary),
            summaryMessage,
            finalizeFrontier: keptRegion.length,
          };
        }

        return { ...opts, prompt: finalPrompt as LanguageModelV3Prompt };
      },
    };
  }
}
