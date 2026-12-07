import { abortable } from '../util/abortable.ts';
import type { SessionRecord } from '../state/session-records.ts';
import { isDeepStrictEqual } from 'node:util';
import { readCompactionDecision, type CompactionDecision } from './compaction-decision.ts';
import { isRecord } from '../util/type-guards.ts';
import { isSystemAuthored } from '../kernel/utils/message-parts.ts';
import type { StateTree } from '../state/state-tree.ts';
import type { RunStatusSink } from './run-status-sink.ts';
import { generateShortId } from '../types/id.ts';
import type { AgentContent } from '../types/content.ts';
import { createTextContent, createAudioContent, createComponent } from '../types/content.ts';
import { ContentType } from '../types/content.ts';
import {
  CHECKPOINT_MAX_BYTES,
  createCheckpointMessage,
  isCheckpointMessage,
  readCheckpointData,
} from './checkpoint.ts';
import { stripModelOnlyContext } from './content-builder.ts';
import { SerialQueue } from '../core/serial-queue.ts';
import { readMessageId } from '../core/agent-state.ts';
import type { ResolvedToolResults } from '../core/blocking.ts';
import { toPersistableMessages } from './serialize.ts';
import type { AgentMessages } from './produced-messages.ts';
import type { AgentContentEvent } from './produced-content.ts';
import { getAgentLogger } from '../types/logger.ts';
import type { CurrentRun } from './resolve-run-status.ts';
import type {
  SessionSummary,
  SessionType,
  SessionStatus,
  ConversationMessage,
  ActivityEntry,
  PersistedContentItem,
  SessionInboxEvent,
} from './types.ts';
import {
  type SessionTypeHandler,
  createDefaultHandlers,
  truncateSessionName,
} from './session-type-handler.ts';

/** Convert a persisted content item to an AgentContent object for consumers. */
export function toAgentContent(item: PersistedContentItem): AgentContent | null {
  if (
    item.type === 'text' &&
    (item.text || item.files?.length || (typeof item.text === 'string' && item.voiceTranscript))
  ) {
    if (item.audioData) {
      return createAudioContent({
        messageId: item.messageId,
        responseId: item.responseId,
        content: { data: item.audioData, text: item.text },
        role: item.role === 'user' ? 'user' : undefined,
      });
    }
    // Legacy records may contain model context; explicitly original text must stay verbatim.
    const text =
      item.role === 'user' && item.authored !== 'user' && !item.voiceTranscript
        ? stripModelOnlyContext(item.text ?? '')
        : (item.text ?? '');
    if (!text && !item.voiceTranscript && !item.files?.length) {
      return null;
    }
    return createTextContent({
      messageId: item.messageId,
      responseId: item.responseId,
      content: text,
      files: item.files,
      authored: item.authored,
      isReasoning: item.isReasoning,
      role: item.role === 'user' ? 'user' : undefined,
      hidden: item.hidden,
      channel: item.channel,
      voiceDelivery: item.voiceDelivery,
      ...(item.voiceTranscript ? { voiceTranscript: item.voiceTranscript } : {}),
      errorCode: item.errorCode,
      billingRecovery: item.billingRecovery,
    });
  }
  if (item.type === 'component' && item.componentName) {
    return createComponent({
      messageId: item.messageId,
      responseId: item.responseId,
      componentName: item.componentName,
      props: item.props ?? {},
      fallbackText: item.fallbackText,
      fallbackMarkdown: item.fallbackMarkdown,
      hidden: item.hidden,
      channel: item.channel,
      voiceDelivery: item.voiceDelivery,
      streaming: item.toolCallId
        ? {
            toolName: item.toolName ?? '',
            toolCallId: item.toolCallId,
            state: item.toolState ?? 'output-available',
            input: {},
            ...(item.toolError !== undefined && { error: item.toolError }),
          }
        : undefined,
    });
  }
  return null;
}

/**
 * Convert a live AgentContent item to a persisted CONTENT# record.
 *
 * Inverse of `toAgentContent`, preserving the stream's `messageId`. Returns
 * null for content kinds CONTENT# does not represent (e.g. Tool lifecycle
 * items, which are observer-only) — matching what `toAgentContent` can load.
 */
export function toPersistedContentItem(content: AgentContent): PersistedContentItem | null {
  if (content.type === ContentType.Text) {
    return {
      messageId: content.messageId,
      responseId: content.responseId,
      role: content.role === 'user' ? 'user' : 'assistant',
      type: 'text',
      text: content.content,
      ...(content.files?.length ? { files: content.files } : {}),
      ...(content.authored ? { authored: content.authored } : {}),
      isReasoning: content.isReasoning,
      hidden: content.hidden,
      channel: content.channel,
      voiceDelivery: content.voiceDelivery,
      ...(content.voiceTranscript ? { voiceTranscript: content.voiceTranscript } : {}),
      ...(content.billingRecovery && {
        errorCode: content.errorCode,
        billingRecovery: content.billingRecovery,
      }),
    };
  }
  if (content.type === ContentType.Audio) {
    return {
      messageId: content.messageId,
      responseId: content.responseId,
      role: content.role === 'user' ? 'user' : 'assistant',
      type: 'text',
      text: content.content.text,
      audioData: content.content.data,
    };
  }
  if (content.type === ContentType.Component) {
    return {
      messageId: content.messageId,
      responseId: content.responseId,
      role: 'assistant',
      type: 'component',
      componentName: content.componentName,
      props: content.props ?? {},
      fallbackText: content.fallbackText,
      fallbackMarkdown: content.fallbackMarkdown,
      toolCallId: content.streaming?.toolCallId,
      toolName: content.streaming?.toolName,
      ...(content.streaming?.state === 'output-error' && {
        toolState: 'output-error',
        toolError: content.streaming.error,
      }),
      hidden: content.hidden,
      channel: content.channel,
      voiceDelivery: content.voiceDelivery,
    };
  }
  return null;
}

/**
 * SessionManager — unified session management using the state tree.
 *
 * Thin wrapper over state.sessions accessor and tree operations.
 * No manual caching, subscription management, or reconnect handling —
 * the state tree owns all of that.
 */
const recordLogger = getAgentLogger();

const EMPTY_MESSAGE_IDS: ReadonlySet<string> = new Set();

function describeCause(cause: unknown): { errorName: string; error: string } {
  return {
    errorName: cause instanceof Error ? cause.name : 'Error',
    error: (cause instanceof Error ? cause.message : String(cause)).slice(0, 1024),
  };
}

/** Construction options for `SessionManager`. */
export interface SessionManagerOptions {
  /**
   * Identity of the agent whose state this manager operates on (the backend it
   * wraps is already agent-scoped). Required when `runStatusSink` is set:
   * every sink event carries it, so hosts receive fully-scoped run-lifecycle
   * events and never reverse-map sessionId → agentId.
   */
  agentId?: string;
  runStatusSink?: RunStatusSink;
}

export class SessionManager {
  #state: StateTree;
  #handlers: Map<SessionType, SessionTypeHandler>;
  /**
   * Present iff a RunStatusSink was injected. Bundles the sink with the
   * manager's agent scope so every emission is fully scoped by construction —
   * a sink without an agentId is rejected in the constructor.
   */
  readonly #runStatusScope?: { sink: RunStatusSink; agentId: string };
  #lastSeqBySession = new Map<string, number>();
  #lastContentSeqByRun = new Map<string, number>();
  #unsavedMessageIds = new Map<string, Set<string>>();
  #recordQueue = new SerialQueue((error) => {
    recordLogger.error('[SessionManager] record task failed', describeCause(error));
  });
  #contentRecordQueue = new SerialQueue((error) => {
    recordLogger.error('[SessionManager] content record task failed', describeCause(error));
  });
  #persistedInitialUserMessages = new Map<string, string>();
  /**
   * MessageIds already written as `partial: true` records (abort/error path).
   * Enforces "one message, one durable record": the partial write is the
   * authoritative durable copy for that message, so a later non-partial
   * re-emission of the same messageId (the terminal drain) is suppressed.
   */
  #partialRecordedMessageIds = new Set<string>();

  constructor(
    state: StateTree,
    opts?: Map<SessionType, SessionTypeHandler> | SessionManagerOptions,
  ) {
    this.#state = state;
    if (opts instanceof Map) {
      this.#handlers = opts;
    } else {
      this.#handlers = createDefaultHandlers();
      if (opts?.runStatusSink) {
        if (opts.agentId === undefined) {
          throw new Error(
            'SessionManager: runStatusSink requires agentId — sink events carry the agent scope',
          );
        }
        this.#runStatusScope = { sink: opts.runStatusSink, agentId: opts.agentId };
      }
    }
  }

  /** Register or replace a handler for a session type. */
  registerHandler(handler: SessionTypeHandler): void {
    this.#handlers.set(handler.type, handler);
  }

  /** Get the handler for a session type. */
  getHandler(type: SessionType): SessionTypeHandler | undefined {
    return this.#handlers.get(type);
  }

  /**
   * Get or create a session. If the session doesn't exist, creates it with
   * the given type and idle status.
   * @param name Optional human-readable name. Ignored if session already exists.
   */
  async getOrCreate(sessionId: string, type: SessionType, name?: string): Promise<SessionSummary> {
    const node = this.#state.sessions.get(sessionId).summary;
    if (!node.loaded) {
      await node.load();
    }
    if (node.data) {
      return node.data as SessionSummary;
    }

    const now = new Date().toISOString();
    const summary: SessionSummary = {
      sessionId,
      type,
      status: 'idle',
      messageCount: 0,
      ...(name ? { name } : {}),
      createdAt: now,
      lastActiveAt: now,
    };

    await node.set(summary);
    return summary;
  }

  /** Get a session by ID. Returns null if not found. */
  async get(sessionId: string): Promise<SessionSummary | null> {
    const node = this.#state.sessions.get(sessionId).summary;
    if (!node.loaded) {
      await node.load();
    }
    return (node.data as SessionSummary) ?? null;
  }

  /** Update session status and touch lastActiveAt. */
  async updateStatus(sessionId: string, status: SessionStatus): Promise<void> {
    const summary = await this.get(sessionId);
    if (!summary) {
      console.warn('[SessionManager] updateStatus: session not found', { sessionId, status });
      return;
    }

    const updated: SessionSummary = {
      ...summary,
      status,
      lastActiveAt: new Date().toISOString(),
    };

    await this.#state.sessions.get(sessionId).summary.set(updated);
  }

  /** Write currentRun = 'processing' at turn start. Must be awaited before output begins. */
  async setCurrentRun(
    sessionId: string,
    opts: { responseId: string; startedAt: number },
  ): Promise<void> {
    await Promise.all([this.#recordQueue.drain(), this.#contentRecordQueue.drain()]);
    this.#unsavedMessageIds.delete(sessionId);
    this.#lastContentSeqByRun.delete(JSON.stringify([sessionId, opts.responseId]));
    if (this.#runStatusScope) {
      const { sink, agentId } = this.#runStatusScope;
      await sink.onRunProcessing({
        agentId,
        sessionId,
        responseId: opts.responseId,
        startedAt: opts.startedAt,
      });
      return;
    }
    const currentRun: CurrentRun = {
      status: 'processing',
      responseId: opts.responseId,
      startedAt: opts.startedAt,
    };
    await this.#state.sessions.get(sessionId).node.at('currentRun').set(currentRun);
  }

  /** Writes a terminal status only if the run is still 'processing' for this responseId (idempotent). */
  async finalizeCurrentRun(
    sessionId: string,
    responseId: string,
    terminalStatus: 'idle' | 'error' | 'aborted',
    error?: unknown,
  ): Promise<void> {
    if (this.#runStatusScope) {
      const { sink, agentId } = this.#runStatusScope;
      await sink.onRunTerminal({
        agentId,
        sessionId,
        responseId,
        status: terminalStatus,
        ...(error !== undefined && { error }),
      });
      return;
    }
    const node = this.#state.sessions.get(sessionId).node.at('currentRun');
    if (!node.loaded) {
      await node.load();
    }
    const existing = node.data as CurrentRun | null | undefined;
    if (!existing) {
      return;
    }
    if (existing.status !== 'processing') {
      return;
    }
    if (existing.responseId !== responseId) {
      return;
    }

    const updated: CurrentRun = { ...existing, status: terminalStatus };
    await node.set(updated);
  }

  /** Update session summary fields (partial update, merges with existing). */
  async update(
    sessionId: string,
    fields: Partial<Omit<SessionSummary, 'sessionId' | 'createdAt'>>,
  ): Promise<void> {
    const summary = await this.get(sessionId);
    if (!summary) {
      console.warn('[SessionManager] update: session not found', { sessionId });
      return;
    }

    const updated: SessionSummary = {
      ...summary,
      ...fields,
      lastActiveAt: fields.lastActiveAt ?? new Date().toISOString(),
    };

    await this.#state.sessions.get(sessionId).summary.set(updated);
  }

  /**
   * Record the engine a session is about to run with (`lastEngine`). Skips the
   * write when unchanged, so the common repeat case costs one cached read.
   * Callers should treat this as best-effort — a failed stamp must not fail
   * the run.
   */
  async recordEngine(sessionId: string, engine: string): Promise<void> {
    const summary = await this.get(sessionId);
    if (!summary || summary.lastEngine === engine) {
      return;
    }
    await this.update(sessionId, { lastEngine: engine });
  }

  /** Record an accepted Builder selection. The caller serializes runs and refreshes the summary. */
  async recordBuilderModel(sessionId: string, model: string): Promise<number | undefined> {
    const summary = await this.get(sessionId);
    if (!summary) return undefined;
    const revision = (summary.lastBuilderModelRevision ?? 0) + 1;
    await this.update(sessionId, { lastBuilderModel: model, lastBuilderModelRevision: revision });
    return revision;
  }

  /**
   * Append a message to a session's LLM history (MSG# record).
   *
   * UI content (CONTENT#) is no longer derived here — it is captured from the
   * agent's content stream and persisted via `recordContent`. Naming is
   * delegated to the SessionTypeHandler registered for the session's type.
   */
  async appendMessage(sessionId: string, message: ConversationMessage): Promise<number> {
    if (isCheckpointMessage(message)) {
      const bytes = Buffer.byteLength(JSON.stringify(message), 'utf8');
      if (bytes > CHECKPOINT_MAX_BYTES) {
        throw new Error(
          `Compaction checkpoint of ${bytes} bytes exceeds the ${CHECKPOINT_MAX_BYTES}-byte inline cap`,
        );
      }
    }
    const sessionNode = this.#state.sessions.get(sessionId);
    const seq = await sessionNode.messages.append(message);

    this.#lastSeqBySession.set(sessionId, seq);

    if (message.role === 'user' || message.role === 'assistant') {
      const summaryNode = sessionNode.summary;
      if (!summaryNode.loaded) {
        await summaryNode.load();
      }
      const summary = summaryNode.data as SessionSummary | undefined;
      if (summary) {
        const updates: Partial<SessionSummary> = {};
        // Stamp the count on the session's FIRST message so an aborted or
        // crashed run can never leave a message-bearing session looking empty
        // (finalizeSession owns the count from an in-memory seq that a restart
        // loses — see "reused Untitled chat" bug). Later messages stay
        // finalize-only to keep the per-message write amplification out.
        if ((summary.messageCount ?? 0) === 0) {
          updates.messageCount = seq;
        }
        const systemAuthored = isRecord(message.data) && isSystemAuthored(message.data);
        if (!summary.nameSource && !systemAuthored) {
          const handler = this.#handlers.get(summary.type);
          const newName = handler ? await handler.resolveSessionName(summary, message) : undefined;
          if (newName !== undefined) {
            const truncated = truncateSessionName(newName);
            if (truncated !== summary.name) {
              updates.name = truncated;
            }
          }
        }
        if (Object.keys(updates).length > 0) {
          await summaryNode.set({ ...summary, ...updates });
        }
      }
    }

    return seq;
  }

  /**
   * Write the session's message count + lastActiveAt once, at run completion.
   * The per-message version of this (in appendMessage) was removed to avoid a
   * summary/SESS# write per message.
   */
  async finalizeSession(sessionId: string): Promise<void> {
    const summaryNode = this.#state.sessions.get(sessionId).summary;
    if (!summaryNode.loaded) {
      await summaryNode.load();
    }
    const summary = summaryNode.data as SessionSummary | undefined;
    if (!summary) {
      return;
    }
    const lastSeq = this.#lastSeqBySession.get(sessionId) ?? 0;
    await summaryNode.set({
      ...summary,
      messageCount: Math.max(lastSeq, summary.messageCount ?? 0),
      lastActiveAt: new Date().toISOString(),
    });
  }

  /**
   * Record an emitted message batch to the session, off the caller's path
   * (ordered, fire-and-forget). The default consumer of an agent's onMessages.
   */
  recordMessages(sessionId: string, event: AgentMessages): void {
    const task = this.#messageRecordTask(sessionId, event);
    if (!task) {
      return;
    }
    this.#recordQueue.enqueue(task);
  }

  /** Record a message batch in queue order and resolve when its durable writes finish. */
  recordMessagesAndWait(sessionId: string, event: AgentMessages): Promise<void> {
    const task = this.#messageRecordTask(sessionId, event);
    return task ? this.#recordQueue.enqueueAndWait(task) : Promise.resolve();
  }

  #messageRecordTask(sessionId: string, event: AgentMessages): (() => Promise<void>) | null {
    if (event.messages.length === 0) {
      return null;
    }
    const { messages, responseId, pendingToolCallIds } = event;
    return async () => {
      const records = toPersistableMessages(messages, {
        responseId,
        pendingToolCallIds,
      });
      for (const [index, record] of records.entries()) {
        try {
          await this.appendMessage(sessionId, record);
        } catch (cause) {
          this.#recordUnsavedMessage(
            { sessionId, responseId, messageId: readMessageId(messages[index]) ?? undefined },
            cause,
          );
        }
      }
    };
  }

  /** Resolve once every queued history write has settled; a failed write is logged, not thrown. */
  flushRecording(): Promise<void> {
    return this.#recordQueue.drain();
  }

  /** Message IDs whose history record failed to save during the session's current run. */
  unsavedMessageIds(sessionId: string): ReadonlySet<string> {
    return this.#unsavedMessageIds.get(sessionId) ?? EMPTY_MESSAGE_IDS;
  }

  #recordUnsavedMessage(
    context: { sessionId: string; responseId: string | null; messageId?: string },
    cause: unknown,
  ): void {
    if (context.messageId !== undefined) {
      const unsaved = this.#unsavedMessageIds.get(context.sessionId) ?? new Set<string>();
      unsaved.add(context.messageId);
      this.#unsavedMessageIds.set(context.sessionId, unsaved);
    }
    recordLogger.error('[SessionManager] record task failed', {
      ...context,
      ...describeCause(cause),
    });
  }

  /**
   * Merge blocking-tool resolutions into the session's durable record, off the
   * caller's path (ordered with message writes on the record queue, so a
   * subsequent loadConversation's flushRecording sees them). A stored click
   * output is never downgraded to a text-bypass null.
   */
  recordResolvedToolResults(
    sessionId: string,
    resolutions: ResolvedToolResults,
    responseId: string | null = null,
  ): void {
    if (Object.keys(resolutions).length === 0) {
      return;
    }
    this.#recordQueue.enqueue(async () => {
      try {
        const node = this.#state.sessions.get(sessionId).resolvedToolResults;
        // Force a fresh read: the builder reuses a warm per-instance StateTree, so a
        // cached node can miss another instance's durable write and regress the merge.
        await node.load({ force: true });
        const existing = node.data ?? {};
        const merged: ResolvedToolResults = { ...existing };
        for (const [toolCallId, output] of Object.entries(resolutions)) {
          if (output === null && typeof merged[toolCallId] === 'string') {
            continue;
          }
          merged[toolCallId] = output;
        }
        await node.set(merged);
      } catch (cause) {
        this.#recordUnsavedMessage({ sessionId, responseId }, cause);
      }
    });
  }

  /** Load the session's accumulated blocking-tool resolutions ({} when none recorded). */
  async loadResolvedToolResults(sessionId: string): Promise<ResolvedToolResults> {
    await this.flushRecording();
    const node = this.#state.sessions.get(sessionId).resolvedToolResults;
    // Force a fresh read so a warm cross-instance node cannot serve a stale map.
    await node.load({ force: true });
    return node.data ?? {};
  }

  /**
   * Declare that the user message for a run is already durable (write-ahead
   * ingress persistence). Suppress only this responseId/messageId pair,
   * regardless of emission order; later user inputs remain eligible.
   */
  markUserMessagePersisted(responseId: string, messageId: string): void {
    this.#persistedInitialUserMessages.set(responseId, messageId);
  }

  #isUserMessageAlreadyPersisted(record: PersistedContentItem): boolean {
    if (record.role !== 'user' || record.responseId === undefined) {
      return false;
    }
    const messageId = this.#persistedInitialUserMessages.get(record.responseId);
    return messageId === record.messageId;
  }

  /**
   * True when a non-partial record duplicates a messageId already persisted
   * via a `partial: true` write — the late re-emission must be skipped so the
   * message keeps exactly one durable CONTENT# record (the marked one).
   */
  #isDuplicateOfPartialRecord(record: PersistedContentItem, partial: true | undefined): boolean {
    return !partial && this.#partialRecordedMessageIds.has(record.messageId);
  }

  /**
   * Record finalized UI content off the caller's path, in emission order.
   * Conversion snapshots state synchronously because the reducer reuses items.
   */
  recordContent(sessionId: string, event: AgentContentEvent): void {
    const records = this.#contentRecords(event);
    if (records.length === 0) {
      return;
    }
    this.#contentRecordQueue.enqueue(this.#contentRecordTask(sessionId, records));
  }

  /** Record a content batch in queue order and resolve when its durable writes finish. */
  recordContentAndWait(sessionId: string, event: AgentContentEvent): Promise<void> {
    const records = this.#contentRecords(event);
    if (records.length === 0) {
      return Promise.resolve();
    }
    return this.#contentRecordQueue.enqueueAndWait(this.#contentRecordTask(sessionId, records));
  }

  #contentRecords(event: AgentContentEvent): PersistedContentItem[] {
    const records: PersistedContentItem[] = [];
    for (const item of event.items) {
      const record = toPersistedContentItem(item);
      if (
        record &&
        !this.#isUserMessageAlreadyPersisted(record) &&
        !this.#isDuplicateOfPartialRecord(record, event.partial)
      ) {
        if (event.partial) {
          records.push({ ...record, partial: true });
        } else {
          records.push(record);
        }
      }
    }
    return records;
  }

  #contentRecordTask(sessionId: string, records: PersistedContentItem[]): () => Promise<void> {
    return async () => {
      for (const record of records) {
        if (this.#isDuplicateOfPartialRecord(record, record.partial)) {
          continue;
        }
        try {
          const seq = await this.appendContent(sessionId, record);
          if (record.partial) {
            this.#partialRecordedMessageIds.add(record.messageId);
          }
          this.#lastContentSeqByRun.set(JSON.stringify([sessionId, record.responseId]), seq);
        } catch (cause) {
          recordLogger.error('[SessionManager] content record task failed', {
            sessionId,
            responseId: record.responseId ?? null,
            messageId: record.messageId,
            ...describeCause(cause),
          });
        }
      }
    };
  }

  /** Resolve once every queued content write has settled; a failed write is logged, not thrown. */
  flushContentRecording(): Promise<void> {
    return this.#contentRecordQueue.drain();
  }

  /**
   * Stamp the run's completion cursor onto the current-run record: the highest
   * CONTENT# seq this SessionManager recorded for the current run (the tracker
   * resets on every `setCurrentRun`). Drains pending content writes itself
   * before reading the cursor, so callers need not flush first. Clients sweep
   * committed content up to this cursor instead of guessing with timed retries.
   * Delegates to the RunStatusSink when one is injected (builder mode — the
   * host owns durable currentRun writes); otherwise writes the node directly.
   * No-ops when the node belongs to a different response or the run recorded
   * nothing (legacy fallback sweeps cover that).
   */
  async stampFinalContentSeq(
    sessionId: string,
    responseId: string,
    completedRun?: CurrentRun,
  ): Promise<void> {
    await this.flushContentRecording();
    const key = JSON.stringify([sessionId, responseId]);
    const finalContentSeq = this.#lastContentSeqByRun.get(key);
    this.#lastContentSeqByRun.delete(key);
    if (finalContentSeq === undefined) {
      return;
    }
    if (this.#runStatusScope) {
      const { sink, agentId } = this.#runStatusScope;
      await sink.onRunContentFlushed({
        agentId,
        sessionId,
        responseId,
        finalContentSeq,
        ...(completedRun ? { completedRun } : {}),
      });
      return;
    }
    const node = this.#state.sessions.get(sessionId).node.at('currentRun');
    if (!node.loaded) {
      await node.load();
    }
    const existing = node.data as CurrentRun | null | undefined;
    if (!existing || existing.responseId !== responseId) {
      return;
    }
    const updated: CurrentRun = { ...existing, ...completedRun, finalContentSeq };
    await node.set(updated);
  }

  /**
   * Write a pending builder-run event to `/inbox/builder-runs/<sessionId>/<eventId>`.
   * Inbox entries are TOP-LEVEL edges around the session record, never nested
   * inside it (UNIFIED_AGENT_RUNTIME_DIRECTION — per-session inboxes are
   * explicitly rejected); the kind-scoped nesting mirrors
   * `/inbox/channels/{type}/{id}/…`.
   */
  async appendInboxEvent(sessionId: string, event: SessionInboxEvent): Promise<void> {
    await this.#state.set(this.#inboxEventPath(sessionId, event.id), event);
  }

  /** Pending builder-run events targeting a session, FIFO by createdAt (id tiebreak). */
  async listInboxEvents(sessionId: string): Promise<SessionInboxEvent[]> {
    const paths = await this.#state.list(`/inbox/builder-runs/${sessionId}/`);
    const events: SessionInboxEvent[] = [];
    for (const path of paths) {
      const value = await this.#state.get<SessionInboxEvent>(path);
      if (value && typeof value.id === 'string' && typeof value.text === 'string') {
        events.push(value);
      }
    }
    events.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return events;
  }

  /** Ack-by-delete: a consumed inbox event is removed (channel-handler precedent). */
  async removeInboxEvent(sessionId: string, eventId: string): Promise<void> {
    await this.#state.delete(this.#inboxEventPath(sessionId, eventId));
  }

  /** Persist a changed event in place (e.g. flagging `needsUser`). */
  async updateInboxEvent(sessionId: string, event: SessionInboxEvent): Promise<void> {
    await this.#state.set(this.#inboxEventPath(sessionId, event.id), event);
  }

  #inboxEventPath(sessionId: string, eventId: string): string {
    return `/inbox/builder-runs/${sessionId}/${eventId}`;
  }

  /**
   * Append a UI content item to a session's content collection.
   *
   * Content items are finalized UI state — what the client renders on reload.
   * Stored as CONTENT# records, append-only, never compacted.
   * Does NOT update session summary (content is UI-only, not LLM state).
   */
  async appendContent(sessionId: string, item: PersistedContentItem): Promise<number> {
    const seq = await this.#state.sessions.get(sessionId).content.append(item);
    return seq;
  }

  /**
   * Load all UI content items for a session. Returns items sorted by
   * sequence number (append order). Returns empty array if no content
   * exists (pre-content-persistence sessions or new sessions).
   */
  async loadContent(sessionId: string): Promise<AgentContent[]> {
    await this.flushContentRecording();
    const contentNode = this.#state.sessions.get(sessionId).content;
    if (!contentNode.loaded) {
      // Cap at 10k items. Content is append-only so long sessions could
      // accumulate more, but in practice a 5000-tool-call session is extreme.
      // If this cap is hit, revisit with cursor-based pagination.
      await contentNode.load({ limit: 10000 });
    }
    const items = [...contentNode.children.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, n]) => n.data as PersistedContentItem);

    const contents: AgentContent[] = [];
    for (const item of items) {
      const content = toAgentContent(item);
      if (content) {
        contents.push(content);
      }
    }
    return contents;
  }

  async commitCompactionDecision(
    sessionId: string,
    decision: CompactionDecision,
    signal: AbortSignal,
  ): Promise<void> {
    await this.#recordQueue.enqueueAndWait(async () => {
      signal.throwIfAborted();
      const previous = await this.loadLatestCompactionRecord(sessionId, signal);
      if (previous?.decision?.decisionId === decision.decisionId) {
        if (!isDeepStrictEqual(previous.decision, decision)) {
          throw new Error('Compaction decision conflict');
        }
        return;
      }
      if ((previous?.decision?.decisionId ?? null) !== decision.previousDecisionId) {
        throw new Error('Compaction predecessor changed');
      }
      const required = new Set([
        decision.firstRetiredMid,
        decision.lastRetiredMid,
        decision.firstKeptMid,
        decision.finalizeThroughMid,
      ]);
      for await (const record of this.#sessionRecords(sessionId, signal)) {
        if (!isRecord(record.data)) {
          continue;
        }
        const options = record.data.providerOptions;
        if (
          isRecord(options) &&
          isRecord(options.agentplace) &&
          typeof options.agentplace.mid === 'string'
        ) {
          required.delete(options.agentplace.mid);
        }
        if (required.size === 0) {
          break;
        }
      }
      if (required.size > 0) {
        throw new Error('Compaction source not admitted to durable history');
      }
      signal.throwIfAborted();
      await this.appendMessage(
        sessionId,
        createCheckpointMessage(
          0,
          decision.summary,
          [decision.archive.path],
          { compaction: decision },
          decision.firstKeptMid,
        ),
      );
    });
  }

  /**
   * Write a compaction snapshot — persists the compacted kernel so it
   * survives restarts. Both builder and deployed agents use this.
   *
   * Passes this manager's append watermark as the snapshot coverage boundary
   * so messages appended concurrently by another writer (with higher seqs)
   * stay in the WAL instead of being marked as covered-but-absent.
   */
  async writeSnapshot(
    sessionId: string,
    messages: Record<string, unknown>[],
  ): Promise<{ snapshotSeq: number }> {
    return this.#state.backend.writeSessionSnapshot(
      sessionId,
      messages,
      this.#lastSeqBySession.get(sessionId),
    );
  }

  /** Load conversation messages for a session. Sorted by sequence number. */
  async loadConversation(sessionId: string): Promise<ConversationMessage[]> {
    // Reading the WAL mid-drain yields orphaned tool calls that HistoryDoctor
    // would "repair" with synthetic results — drain our own writes first.
    await this.flushRecording();

    // Try snapshot + WAL loading first (fast path for sessions with compaction snapshots)
    const snapshotResult = await this.#state.backend.loadSession(sessionId);
    if (snapshotResult !== null) {
      // Trust the result even when empty — backend already completed the scan.
      // Returning early prevents a second redundant DDB scan for new/pre-snapshot sessions.
      return snapshotResult.messages;
    }

    // Fallback: backend returned null (e.g. RpcStateBackend doesn't implement loadSession).
    const messagesNode = this.#state.sessions.get(sessionId).messages;
    if (!messagesNode.loaded) {
      await messagesNode.load({ limit: 1000 });
    }
    const allMessages = [...messagesNode.children.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, n]) => n.data as ConversationMessage);

    // Checkpoint rows are markers for snapshot-capable backends. On this
    // fallback path the snapshot that holds the kept hot zone is unreadable,
    // so slicing at the checkpoint would drop the kept-recent messages —
    // replay the full WAL instead and hide the marker rows.
    return allMessages.filter((msg) => !isCheckpointMessage(msg));
  }

  /**
   * Latest durable compaction decision, read from raw WAL pages independently of
   * StateTree hydration and the snapshot's filtered conversation. Walk backwards
   * until a checkpoint is found or storage confirms the session never compacted.
   */
  async loadLatestCompactionRecord(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{
    summary: string | null;
    firstKeptMid: string | null;
    decision?: CompactionDecision;
  } | null> {
    for await (const message of this.#sessionRecords(sessionId, signal)) {
      const data = readCheckpointData(message);
      if (data === null) {
        continue;
      }
      const decision = readCompactionDecision(data.metadata.compaction);
      if (data.metadata.compaction !== undefined && !decision) {
        throw new Error('Invalid durable compaction decision');
      }
      if (
        decision &&
        (decision.summary !== data.summary || decision.firstKeptMid !== data.firstKeptMid)
      ) {
        throw new Error('Invalid durable checkpoint: inconsistent decision envelope');
      }
      return {
        summary: data.summary,
        firstKeptMid: data.firstKeptMid ?? null,
        ...(decision && { decision }),
      };
    }
    return null;
  }

  async *#sessionRecords(sessionId: string, signal?: AbortSignal): AsyncGenerator<SessionRecord> {
    const limit = 128;
    // One deadline for the whole scan, including adapters that cannot cancel in-flight I/O.
    const deadline = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
    let beforeSeq: number | undefined;
    while (true) {
      deadline.throwIfAborted();
      const records = await abortable(
        () => this.#state.backend.loadSessionRecords(sessionId, { limit, beforeSeq }),
        deadline,
      );
      records.sort((a, b) => b.seq - a.seq);
      if (beforeSeq !== undefined && records.length > 0 && records[0].seq >= beforeSeq) {
        throw new Error('Session record cursor did not advance');
      }
      for (const entry of records) {
        deadline.throwIfAborted();
        const record =
          'deferred' in entry
            ? await abortable(
                () => this.#state.backend.loadSessionRecord(sessionId, entry.seq),
                deadline,
              )
            : entry;
        deadline.throwIfAborted();
        if ('unavailable' in record) {
          const gap = { sessionId, seq: record.seq, reason: record.unavailable };
          if (record.lost) {
            recordLogger.error('[SessionManager] Session record lost', gap);
          } else {
            recordLogger.warn('[SessionManager] Session record temporarily unreadable', gap);
          }
          continue;
        }
        yield record;
      }
      if (records.length < limit) {
        return;
      }
      beforeSeq = records[records.length - 1].seq;
    }
  }

  /** Load only messages added after a given sequence number (incremental load). */
  async loadMessagesSince(sessionId: string, afterSeq: number): Promise<ConversationMessage[]> {
    // Force reload to get latest messages
    const messagesNode = this.#state.sessions.get(sessionId).messages;
    await messagesNode.load({ limit: 1000, force: true });
    const allMessages = [...messagesNode.children.entries()];
    return allMessages
      .filter(([key]) => {
        const seq = parseInt(key, 10);
        return seq > afterSeq;
      })
      .map(([, node]) => node.data as ConversationMessage);
  }

  /** Append an activity entry to a session's activity log. */
  async logActivity(sessionId: string, entry: ActivityEntry): Promise<void> {
    const id = generateShortId(6);
    const path = `/sessions/${sessionId}/activity/${entry.timestamp}_${id}`;
    await this.#state.at(path).set(entry);
  }

  /** Get the activity log for a session. */
  async getActivity(sessionId: string): Promise<ActivityEntry[]> {
    const activityNode = this.#state.sessions.get(sessionId).activity;
    await activityNode.load({ depth: 1 });
    const entries = [...activityNode.children.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, node]) => node.data as ActivityEntry)
      .filter(Boolean);
    return entries;
  }

  /** Delete a session — removes summary, all messages, and activity entries. */
  async delete(sessionId: string): Promise<void> {
    await this.#state.sessions.get(sessionId).delete();
  }

  /** List all sessions for this agent. */
  async listSessions(): Promise<SessionSummary[]> {
    return this.#state.sessions.list();
  }

  /** No-op — state tree owns cache and subscription lifecycle. */
  evictFromCache(_sessionId: string): void {}

  /** No-op — state tree owns cache lifecycle. */
  clearCache(): void {}

  /** No-op — state tree owns subscription lifecycle. */
  dispose(): void {}
}
