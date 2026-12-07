import type { Tool as AiSdkTool } from 'ai';
import { truncateTextMiddle } from '../../util/truncate-text.ts';
import type { ToolResultOutput } from '@ai-sdk/provider-utils';
import type { JSONValue } from '@ai-sdk/provider';
import type { ToolOutput, ToolOutputMultiContent } from '../../types/tool-output.ts';

export const DEFAULT_TOOL_OUTPUT_CHAR_LIMIT = 50_000;

const SHORT_MARKER = '[TRUNCATED]';

function truncationMarker(value: string, toolName: string): string {
  return `\n[TRUNCATED — ${toolName} output: ${value.length} characters]\n`;
}

// Marker prefix `[TRUNCATED` is load-bearing — `isStoredReference()` in
// tool-result-compaction.ts relies on it for cache-stability hints.
function capString(value: string, limit: number, toolName: string): string {
  if (value.length <= limit) return value;
  const detailedMarker = truncationMarker(value, toolName);
  const marker = detailedMarker.length < limit ? detailedMarker : SHORT_MARKER;
  return truncateTextMiddle(value, limit, marker);
}

/** Counts the omitted texts, or is the short marker when the counted one cannot fit `limit`. */
function omissionMarker(omitted: number, total: number, limit: number, toolName: string): string {
  const marker = (count: number) =>
    `[TRUNCATED — ${toolName} output: ${count} of ${total} text parts omitted]`;
  return marker(total).length <= limit ? marker(omitted) : SHORT_MARKER;
}

/**
 * Keeps texts in order while they fit `limit`. The first text that does not fit
 * is cut when the remainder holds its truncation marker and omitted (`null`)
 * otherwise, so no cut is a bare stub; every later text is omitted.
 */
function keepInOrder(
  texts: readonly string[],
  limit: number,
  toolName: string,
): Array<string | null> {
  let remaining = limit;
  let spent = false;
  return texts.map((text) => {
    if (spent) return null;
    if (text.length <= remaining) {
      remaining -= text.length;
      return text;
    }
    spent = true;
    if (remaining <= truncationMarker(text, toolName).length) return null;
    return capString(text, remaining, toolName);
  });
}

interface CappedTexts {
  /** Each input text as kept or cut, or `null` when omitted. */
  texts: Array<string | null>;
  /** One marker counting the omitted texts, appended after every other part. */
  omissionMarker: string | null;
}

/**
 * Spends one `limit` across the texts of a single tool result, in order, or
 * returns `null` when they already fit. The omission marker is reserved inside
 * the limit whenever the limit can hold it, so capping a capped result returns
 * it unchanged.
 */
function capTexts(texts: readonly string[], limit: number, toolName: string): CappedTexts | null {
  const total = texts.reduce((sum, text) => sum + text.length, 0);
  if (total <= limit) return null;
  const kept = keepInOrder(texts, limit, toolName);
  if (!kept.includes(null)) return { texts: kept, omissionMarker: null };
  const reserve = omissionMarker(texts.length, texts.length, limit, toolName).length;
  const reserved = keepInOrder(texts, Math.max(limit - reserve, 0), toolName);
  const omitted = reserved.filter((text) => text === null).length;
  return {
    texts: reserved,
    omissionMarker: omissionMarker(omitted, texts.length, limit, toolName),
  };
}

/** Characters of text a tool output carries, or `undefined` when it carries only media. */
export function toolOutputTextLength(output: ToolOutput): number | undefined {
  if (typeof output === 'string') return output.length;
  if (output.type !== 'multi-content') return undefined;
  let length = 0;
  for (const part of output.parts) {
    if (part.kind === 'text') length += part.text.length;
  }
  return length;
}

/**
 * Caps a text output, and the total text of a multi-content output, at `limit`
 * characters. Texts past a spent limit become one trailing marker part that
 * counts them. Media parts and the media-only variants pass through unchanged.
 */
export function applyToolOutputCharLimit(
  output: ToolOutput,
  limit: number,
  toolName: string,
): ToolOutput {
  if (typeof output === 'string') return capString(output, limit, toolName);
  if (output.type !== 'multi-content') return output;
  const texts = output.parts.flatMap((part) => (part.kind === 'text' ? [part.text] : []));
  const capped = capTexts(texts, limit, toolName);
  if (capped === null) return output;
  let index = 0;
  const parts = output.parts.flatMap((part): ToolOutputMultiContent['parts'] => {
    if (part.kind !== 'text') return [part];
    const text = capped.texts[index];
    index += 1;
    return text === null ? [] : [{ ...part, text }];
  });
  if (capped.omissionMarker !== null) parts.push({ kind: 'text', text: capped.omissionMarker });
  return { ...output, parts };
}

export function capToolResultOutput(
  out: ToolResultOutput,
  limit: number,
  toolName: string,
): ToolResultOutput {
  switch (out.type) {
    case 'text':
      if (out.value.length <= limit) return out;
      return { ...out, value: capString(out.value, limit, toolName) };
    case 'error-text':
      if (out.value.length <= limit) return out;
      return { ...out, value: capString(out.value, limit, toolName) };
    case 'json': {
      // Convert to text on cap — cutting raw JSON in place yields invalid syntax.
      const serialized = JSON.stringify(out.value ?? null);
      if (serialized.length <= limit) return out;
      return {
        type: 'text',
        value: capString(serialized, limit, toolName),
        ...(out.providerOptions ? { providerOptions: out.providerOptions } : {}),
      };
    }
    case 'error-json': {
      const serialized = JSON.stringify(out.value ?? null);
      if (serialized.length <= limit) return out;
      return {
        type: 'error-text',
        value: capString(serialized, limit, toolName),
        ...(out.providerOptions ? { providerOptions: out.providerOptions } : {}),
      };
    }
    case 'content': {
      const texts = out.value.flatMap((part) => (part.type === 'text' ? [part.text] : []));
      const capped = capTexts(texts, limit, toolName);
      if (capped === null) return out;
      let index = 0;
      const value = out.value.flatMap((part): typeof out.value => {
        if (part.type !== 'text') return [part];
        const text = capped.texts[index];
        index += 1;
        return text === null ? [] : [{ ...part, text }];
      });
      if (capped.omissionMarker !== null) value.push({ type: 'text', text: capped.omissionMarker });
      return { ...out, value };
    }
    default:
      return out;
  }
}

// Native AI-SDK / MCP / provider tools bypass AgentService.executeTool;
// `toModelOutput` is the only chokepoint where their result can be capped.
// Note: AI SDK's createToolModelOutput short-circuits to error-text/error-json
// before calling toModelOutput when errorMode is set, so thrown errors bypass
// this wrapper — consistent with spec §3 (errors are not capped).
export function wrapAiSdkToolWithOutputCap<TIn, TOut>(
  tool: AiSdkTool<TIn, TOut>,
  limit: number,
  toolName: string,
): AiSdkTool<TIn, TOut> {
  const original = (tool as { toModelOutput?: (args: unknown) => unknown | Promise<unknown> })
    .toModelOutput;

  const wrappedToModelOutput = async (args: {
    toolCallId: string;
    input: TIn;
    output: TOut;
  }): Promise<ToolResultOutput> => {
    let raw: ToolResultOutput;
    if (original) {
      raw = (await original(args)) as ToolResultOutput;
    } else {
      raw =
        typeof args.output === 'string'
          ? { type: 'text', value: args.output }
          : { type: 'json', value: (args.output ?? null) as JSONValue };
    }
    return capToolResultOutput(raw, limit, toolName);
  };

  return { ...tool, toModelOutput: wrappedToModelOutput } as AiSdkTool<TIn, TOut>;
}
