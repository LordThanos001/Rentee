/**
 * Turn context — host-composed context persisted as a marked part of the user turn.
 *
 * A host that sets `TurnInputProcessorConfig.turnContext` writes the composer's text as the first
 * text part of the turn's user message, marked `providerOptions.agentplace.turnContext = true`.
 * Readers that present the visitor's words (session titles, the content builder's fallback) skip
 * marked parts; model-facing readers see them like any other history.
 */

import type { ModelMessage, TextPart } from '@ai-sdk/provider-utils';
import { readMessageId } from '../kernel/utils/message-parts.ts';
import { isRecord } from '../util/type-guards.ts';
import type { CompactionDecision } from './compaction-decision.ts';

export interface TurnContextInput {
  readonly history: readonly ModelMessage[];
  /** Index of the first model-visible message: the compaction decision's firstKeptMid, else 0. */
  readonly visibleFrom: number;
  readonly channelContext?: string;
}

/** Returns the turn's context text; an empty string adds no part. */
export type TurnContextComposer = (input: TurnContextInput) => Promise<string>;

/** A text part carrying the turn-context marker. */
export function turnContextPart(text: string): TextPart {
  return { type: 'text', text, providerOptions: { agentplace: { turnContext: true } } };
}

export function isTurnContextPart(part: unknown): boolean {
  if (!isRecord(part) || part.type !== 'text' || !isRecord(part.providerOptions)) {
    return false;
  }
  const agentplace = part.providerOptions.agentplace;
  return isRecord(agentplace) && agentplace.turnContext === true;
}

/** Standalone mid→index lookup; the compaction middleware is not touched. */
export function resolveVisibleFrom(
  history: readonly ModelMessage[],
  decision: CompactionDecision | null,
): number {
  if (!decision) {
    return 0;
  }
  const index = history.findIndex((message) => readMessageId(message) === decision.firstKeptMid);
  return index < 0 ? 0 : index;
}

/** Texts of parts marked `agentplace.turnContext` from `visibleFrom` on, oldest first. */
export function visibleTurnContextTexts(
  history: readonly ModelMessage[],
  visibleFrom: number,
): string[] {
  const texts: string[] = [];
  for (const message of history.slice(Math.max(0, visibleFrom))) {
    if (message.role !== 'user' || !Array.isArray(message.content)) {
      continue;
    }
    for (const part of message.content) {
      if (part.type === 'text' && isTurnContextPart(part)) {
        texts.push(part.text);
      }
    }
  }
  return texts;
}
