/**
 * Content builder — converts ModelMessages into PersistedContentItems.
 *
 * Called at natural boundaries in the agent tool loop (model call complete,
 * tool execution complete) to build the finalized UI content for CONTENT#
 * persistence.
 *
 * Content items are produced from:
 * - User messages → text content item
 * - Assistant messages → text content item
 * - Tool/system messages → no content items (component tools persist their
 *   own UI state via `uiProps`, captured from the live content stream by
 *   `SessionManager.recordContent` — see session-manager.ts)
 */

import { generateShortId } from '../types/id.ts';
import type { PersistedContentItem } from './types.ts';
import { isSystemAuthored } from '../kernel/utils/message-parts.ts';
import { isRecord } from '../util/type-guards.ts';
import type { ContentFile, UserContentInput } from '../types/content.ts';
import { isTurnContextPart } from './turn-context.ts';
import type { ProviderOptions } from '@ai-sdk/provider-utils';

/** Explicit empty input suppresses transcript projection for model-only continuations. */
export function userContentOptions(content: readonly UserContentInput[]): ProviderOptions {
  return {
    agentplace: {
      userContent: content.map((entry) => ({
        messageId: entry.messageId,
        text: entry.text,
        ...(entry.files?.length ? { files: entry.files.map((file) => ({ ...file })) } : {}),
        ...(entry.persisted ? { persisted: true } : {}),
      })),
    },
  };
}

/** Content ids of a message's `agentplace.userContent` entries the host had already persisted. */
export function persistedUserContentIds(msg: Record<string, unknown>): string[] {
  const options = msg.providerOptions;
  if (!isRecord(options) || !isRecord(options.agentplace)) return [];
  const content = options.agentplace.userContent;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const entry of content) {
    if (isRecord(entry) && entry.persisted === true && typeof entry.messageId === 'string') {
      ids.push(entry.messageId);
    }
  }
  return ids;
}

/**
 * Hosts may combine user inputs into one model message while retaining each input's
 * original text, files and content identity in agentplace.userContent. Model-only
 * attachment instructions must not replace that presentation when history reloads.
 */
function userContentItems(
  msg: Record<string, unknown>,
  responseId: string | undefined,
): PersistedContentItem[] | undefined {
  const options = msg.providerOptions;
  if (!isRecord(options) || !isRecord(options.agentplace)) return undefined;
  const content = options.agentplace.userContent;
  if (!Array.isArray(content)) return undefined;
  const items: PersistedContentItem[] = [];
  for (const entry of content) {
    if (
      !isRecord(entry) ||
      typeof entry.text !== 'string' ||
      typeof entry.messageId !== 'string' ||
      !entry.messageId
    )
      continue;
    const files: ContentFile[] = [];
    if (Array.isArray(entry.files)) {
      for (const file of entry.files) {
        if (!isRecord(file) || typeof file.name !== 'string' || typeof file.type !== 'string')
          continue;
        files.push({
          name: file.name,
          type: file.type,
          ...(typeof file.url === 'string' ? { url: file.url } : {}),
          ...(typeof file.description === 'string' ? { description: file.description } : {}),
        });
      }
    }
    if (!entry.text && !files.length) continue;
    items.push({
      messageId: entry.messageId,
      responseId,
      role: 'user',
      type: 'text',
      text: entry.text,
      authored: 'user',
      ...(files.length ? { files } : {}),
    });
  }
  return items;
}

/**
 * Build content items from a single ModelMessage.
 *
 * @param msg - An AI SDK ModelMessage (role + content)
 * @param responseId - The response ID for this agent turn
 */
/** Durable content id supplied by whoever injected the message, when it owns one. */
function contentMessageId(msg: Record<string, unknown>): string | null {
  const providerOptions = msg.providerOptions as Record<string, unknown> | undefined;
  const agentplace = providerOptions?.agentplace as Record<string, unknown> | undefined;
  const id = agentplace?.contentMessageId;
  return typeof id === 'string' && id ? id : null;
}

export function buildContentItems(
  msg: Record<string, unknown>,
  responseId: string | undefined,
): PersistedContentItem[] {
  if (isSystemAuthored(msg as never)) {
    return [];
  }

  const role = msg.role as string;
  if (role === 'tool' || role === 'system') {
    return [];
  }

  const items: PersistedContentItem[] = [];

  if (role === 'user') {
    const authored = userContentItems(msg, responseId);
    if (authored) return authored;
    const raw = extractText(msg);
    const text = raw ? stripModelOnlyContext(raw) : null;
    if (text) {
      items.push({
        messageId: contentMessageId(msg) ?? generateShortId(8),
        responseId,
        role: 'user',
        type: 'text',
        text,
      });
    }
    return items;
  }

  if (role === 'assistant') {
    const content = msg.content;
    if (!Array.isArray(content)) {
      if (typeof content === 'string' && content) {
        items.push({
          messageId: generateShortId(8),
          responseId,
          role: 'assistant',
          type: 'text',
          text: content,
        });
      }
      return items;
    }

    for (const part of content as Array<Record<string, unknown>>) {
      if (part.type === 'text' && typeof part.text === 'string' && part.text) {
        items.push({
          messageId: generateShortId(8),
          responseId,
          role: 'assistant',
          type: 'text',
          text: part.text,
        });
      } else if (part.type === 'reasoning' && typeof part.text === 'string' && part.text) {
        items.push({
          messageId: generateShortId(8),
          responseId,
          role: 'assistant',
          type: 'text',
          text: part.text,
          isReasoning: true,
        });
      }
    }
  }

  return items;
}

/** Extract plain text from a ModelMessage's content field, skipping marked turn-context parts. */
function extractText(msg: Record<string, unknown>): string | null {
  if (typeof msg.content === 'string') {
    return msg.content || null;
  }
  if (Array.isArray(msg.content)) {
    const textParts = (msg.content as Array<Record<string, unknown>>)
      .filter((part) => part.type === 'text' && !isTurnContextPart(part))
      .map((part) => part.text as string)
      .filter(Boolean);
    return textParts.length > 0 ? textParts.join('') : null;
  }
  return null;
}

/**
 * Strip framework-injected context blocks from raw user/assistant text so the
 * persisted/replayed record shows what the human actually wrote, not the
 * model's working context.
 */
export function stripModelOnlyContext(text: string): string {
  return text
    .replace(/<internal_request_metadata>[\s\S]*?<\/internal_request_metadata>\n[^\n]*/g, '')
    .replace(/<ui_action>[\s\S]*?<\/ui_action>\n[^\n]*/g, '')
    .replace(/<actions_since_last_message>[\s\S]*?<\/actions_since_last_message>/g, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .trim();
}
