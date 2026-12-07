/**
 * Typed extractors for AI SDK V3 message content parts.
 *
 * Single source of truth for part-type logic. Consumers use these
 * instead of repeating if-else chains over part.type.
 */

import type { LanguageModelV3Message } from '@ai-sdk/provider';
import type { ModelMessage } from '@ai-sdk/provider-utils';
import { isRecord } from '../../util/type-guards.ts';

// ============================================================================
// Part type guards
// ============================================================================

// biome-ignore lint/suspicious/noExplicitAny: AI SDK V3 message parts are loosely typed
type AnyPart = any;

export function isTextPart(part: unknown): part is { type: 'text'; text: string } {
  return !!part && typeof part === 'object' && (part as AnyPart).type === 'text';
}

export function isReasoningPart(part: unknown): part is { type: 'reasoning'; text: string } {
  return !!part && typeof part === 'object' && (part as AnyPart).type === 'reasoning';
}

export function isToolCallPart(
  part: unknown,
): part is { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown } {
  return !!part && typeof part === 'object' && (part as AnyPart).type === 'tool-call';
}

export function isToolResultPart(part: unknown): part is {
  type: 'tool-result';
  toolCallId: string;
  toolName: string;
  output: { type: string; value?: unknown };
} {
  return !!part && typeof part === 'object' && (part as AnyPart).type === 'tool-result';
}

// ============================================================================
// Content extractors
// ============================================================================

function getParts(msg: LanguageModelV3Message): unknown[] {
  if (!Array.isArray(msg.content)) return [];
  return msg.content;
}

/** Extract concatenated text from all text parts in a message. Handles string content too. */
export function getTextContent(msg: LanguageModelV3Message): string {
  // biome-ignore lint/suspicious/noExplicitAny: some messages use plain string content
  const content = (msg as AnyPart).content;
  if (typeof content === 'string') return content;
  return getParts(msg)
    .filter(isTextPart)
    .map((p) => p.text)
    .join('\n');
}

/** Extract concatenated reasoning/thinking content. */
export function getReasoningContent(msg: LanguageModelV3Message): string {
  return getParts(msg)
    .filter(isReasoningPart)
    .map((p) => p.text)
    .join('\n');
}

/** Extract all tool-call parts. */
export function getToolCalls(
  msg: LanguageModelV3Message,
): Array<{ type: 'tool-call'; toolCallId: string; toolName: string; input: unknown }> {
  return getParts(msg).filter(isToolCallPart);
}

/** Extract all tool-result parts. */
export function getToolResults(msg: LanguageModelV3Message): Array<{
  type: 'tool-result';
  toolCallId: string;
  toolName: string;
  output: { type: string; value?: unknown };
}> {
  return getParts(msg).filter(isToolResultPart);
}

/** Extract string value from a tool result output. Returns null for binary/non-extractable. */
export function getToolResultString(output: { type: string; value?: unknown }): string | null {
  if (
    (output.type === 'text' || output.type === 'error-text') &&
    typeof output.value === 'string'
  ) {
    return output.value;
  }
  if (output.type === 'json' || output.type === 'error-json') {
    try {
      return JSON.stringify(output.value);
    } catch {
      return null;
    }
  }
  if (
    output.value instanceof Uint8Array ||
    (typeof Buffer !== 'undefined' && Buffer.isBuffer?.(output.value))
  ) {
    return null;
  }
  return null;
}

/** Detect data-URI or base64 strings that are meaningless as summary text. */
export function looksLikeBinaryString(s: string): boolean {
  if (s.startsWith('data:')) return true;
  if (s.length < 200) return false;
  return /^[A-Za-z0-9+/=\s]{200,}$/.test(s.slice(0, 500));
}

// ============================================================================
// providerOptions helpers
// ============================================================================

/** A message in any stored shape; `providerOptions.agentplace` may carry the metadata. */
type MessageWithOptions = { providerOptions?: unknown };

/** Get agentplace metadata from message providerOptions. */
export function getAgentplaceMetadata(msg: MessageWithOptions): Record<string, unknown> | null {
  if (!isRecord(msg.providerOptions)) return null;
  const agentplace = msg.providerOptions.agentplace;
  return isRecord(agentplace) ? agentplace : null;
}

/**
 * Whether a message was authored by the system rather than by the user.
 *
 * `injected` answers a different question — *did this message open a turn?* —
 * and only `groupIntoTurns` should read it. Other concerns need authorship
 * instead: whether the message is user-visible content (`buildContentItems`),
 * whether it counts as a real message to compact after
 * (`compaction.middleware`), and whether it may name a session
 * (`SessionManager`, the Builder naming task). A steered user message is
 * injected mid-turn yet user-authored, so it answers those the opposite way
 * from system boundary context — which is why one boolean cannot serve all.
 *
 * Legacy data needs no migration: `injected` has only ever been set by
 * system-authored injections (boundary context, compaction summaries), so an
 * injected message with no recorded authorship is unambiguously system's. A
 * user-authored injection must therefore mark itself `authored: 'user'`
 * explicitly — absent, the legacy branch would classify it as system's and it
 * would vanish from the UI.
 */
export function isSystemAuthored(msg: MessageWithOptions): boolean {
  const meta = getAgentplaceMetadata(msg);
  if (meta?.authored === 'system') return true;
  if (meta?.authored === 'user') return false;
  return meta?.injected === true;
}

/**
 * Whether a user-role message opens a conversation turn: the owner's own message, not a mid-turn
 * injection (an owner steer rides inside the running response) and not the host's voice. Turn
 * splitters and "everything after the last real user message" windows ask this question;
 * `isSystemAuthored` alone answers "did the owner say this", which a steer answers differently.
 */
export function isTurnOpeningUserMessage(msg: MessageWithOptions & { role?: unknown }): boolean {
  if (msg.role !== 'user' || isSystemAuthored(msg)) return false;
  return getAgentplaceMetadata(msg)?.injected !== true;
}

/** Check if message has a specific agentplace type marker. */
export function hasAgentplaceType(
  msg: LanguageModelV3Message | ModelMessage,
  type: string,
): boolean {
  const meta = getAgentplaceMetadata(msg);
  return meta?.type === type;
}

/**
 * `agentplace.type` of the continuation message the agent records after a response stops at a
 * generation limit. It is stored, system-authored and carries a `mid`, so every rebuild of the
 * prompt (the next step, a retry, a cold reload) replays the bytes the model saw.
 */
export const GENERATION_LIMIT_FEEDBACK_TYPE = 'generation-limit';

/** `agentplace.type` of the feedback recorded when a turn policy continues with restricted tools. */
export const TURN_CONTINUATION_FEEDBACK_TYPE = 'turn-continuation';

/** Whether the message is the stored, system-authored continuation after a generation limit. */
export function isGenerationLimitFeedback(msg: MessageWithOptions & { role?: unknown }): boolean {
  return (
    msg.role === 'user' &&
    isSystemAuthored(msg) &&
    getAgentplaceMetadata(msg)?.type === GENERATION_LIMIT_FEEDBACK_TYPE
  );
}

/** Assigned id (`providerOptions.agentplace.mid`) of a message, or null when it has none. */
export function readMessageId(message: ModelMessage): string | null {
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
