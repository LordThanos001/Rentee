/** Public website controls. This channel never accepts dashboard or evaluation commands. */
export const EMBED_PROTOCOL = 1;
export const EMBED_CHANNEL = 'agentplace.embed';

export type EmbedVoiceState = 'inactive' | 'connecting' | 'active' | 'failed';
export type EmbedEntry = 'input' | 'voice' | 'compact';
export type EmbedContext = Readonly<Record<string, string | number | boolean | null>>;
export interface EmbedReceipt {
  responseId: string;
  queued: boolean;
}
export type EmbedCommand =
  | { type: 'initialize'; sessionId: string; entry: EmbedEntry }
  | { type: 'open' }
  | { type: 'close' }
  | { type: 'sendMessage'; text: string }
  | { type: 'setContext'; context: EmbedContext }
  | { type: 'stopVoice' }
  | { type: 'destroy' };
export type EmbedEvent =
  | { type: 'expanded' }
  | { type: 'ready' }
  | { type: 'open' }
  | { type: 'close' }
  | { type: 'collapsed' }
  | { type: 'height'; height: number }
  | { type: 'voice'; active: boolean; muted: boolean; state: EmbedVoiceState }
  | { type: 'session'; sessionId: string }
  | { type: 'error'; message: string };
export type EmbedMessage =
  | { kind: 'call'; id: string; command: EmbedCommand }
  | { kind: 'result'; id: string; ok: true; result?: EmbedReceipt }
  | { kind: 'result'; id: string; ok: false; error: string }
  | { kind: 'event'; event: EmbedEvent };

export function isEmbedRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundedText(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length <= length;
}

/** Website context is bounded reference material, never identity or authorization. */
export function parseEmbedContext(value: unknown): EmbedContext {
  if (!isEmbedRecord(value) || Object.keys(value).length > 32) {
    throw new Error('Invalid website context');
  }
  const entries: Array<[string, string | number | boolean | null]> = [];
  for (const [key, item] of Object.entries(value)) {
    if (!key || key.length > 64 || ['__proto__', 'constructor', 'prototype'].includes(key)) {
      throw new Error('Invalid website context key');
    }
    if (item === null) {
      entries.push([key, null]);
    } else if (typeof item === 'boolean') {
      entries.push([key, item]);
    } else if (typeof item === 'number' && Number.isFinite(item)) {
      entries.push([key, item]);
    } else if (boundedText(item, 2048)) {
      entries.push([key, item]);
    } else {
      throw new Error('Website context must contain short text, numbers, or booleans');
    }
  }
  const context = Object.fromEntries(entries);
  if (new TextEncoder().encode(JSON.stringify(context)).byteLength > 8192) {
    throw new Error('Website context is too long');
  }
  return Object.freeze(context);
}

export function parseEmbedCommand(value: unknown): EmbedCommand {
  if (!isEmbedRecord(value)) {
    throw new Error('Invalid embed command');
  }
  switch (value.type) {
    case 'initialize':
      if (
        !boundedText(value.sessionId, 128) ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value.sessionId)
      ) {
        break;
      }
      if (value.entry !== 'input' && value.entry !== 'voice' && value.entry !== 'compact') {
        break;
      }
      return { type: value.type, sessionId: value.sessionId, entry: value.entry };
    case 'sendMessage':
      if (!boundedText(value.text, 16_000) || !value.text.trim()) {
        break;
      }
      return { type: value.type, text: value.text };
    case 'setContext':
      return { type: value.type, context: parseEmbedContext(value.context) };
    case 'open':
    case 'close':
    case 'stopVoice':
    case 'destroy':
      return { type: value.type };
  }
  throw new Error('Unknown or invalid embed command');
}

export function parseEmbedEvent(value: unknown): EmbedEvent {
  if (!isEmbedRecord(value)) {
    throw new Error('Invalid embed event');
  }
  switch (value.type) {
    case 'expanded':
    case 'ready':
    case 'open':
    case 'close':
    case 'collapsed':
      return { type: value.type };
    case 'height':
      if (
        typeof value.height === 'number' &&
        Number.isFinite(value.height) &&
        value.height > 0 &&
        value.height < 1000
      ) {
        return { type: value.type, height: value.height };
      }
      break;
    case 'voice':
      if (
        typeof value.active === 'boolean' &&
        typeof value.muted === 'boolean' &&
        (value.state === 'inactive' ||
          value.state === 'connecting' ||
          value.state === 'active' ||
          value.state === 'failed')
      ) {
        return { type: value.type, active: value.active, muted: value.muted, state: value.state };
      }
      break;
    case 'session':
      if (boundedText(value.sessionId, 128) && value.sessionId) {
        return { type: value.type, sessionId: value.sessionId };
      }
      break;
    case 'error':
      if (boundedText(value.message, 1000)) {
        return { type: value.type, message: value.message };
      }
  }
  throw new Error('Unknown or invalid embed event');
}

/** Parse once after the origin/source-checked handshake establishes a private port. */
export function parseEmbedMessage(value: unknown): EmbedMessage {
  if (!isEmbedRecord(value)) {
    throw new Error('Invalid embed message');
  }
  if (value.kind === 'event') {
    return { kind: 'event', event: parseEmbedEvent(value.event) };
  }
  if (!boundedText(value.id, 128) || !value.id) {
    throw new Error('Invalid embed correlation ID');
  }
  if (value.kind === 'call') {
    return { kind: 'call', id: value.id, command: parseEmbedCommand(value.command) };
  }
  if (value.kind === 'result' && value.ok === true) {
    if (value.result === undefined) {
      return { kind: 'result', id: value.id, ok: true };
    }
    if (
      isEmbedRecord(value.result) &&
      boundedText(value.result.responseId, 128) &&
      value.result.responseId &&
      typeof value.result.queued === 'boolean'
    ) {
      return {
        kind: 'result',
        id: value.id,
        ok: true,
        result: { responseId: value.result.responseId, queued: value.result.queued },
      };
    }
  }
  if (value.kind === 'result' && value.ok === false && boundedText(value.error, 1000)) {
    return { kind: 'result', id: value.id, ok: false, error: value.error };
  }
  throw new Error('Invalid embed response');
}
