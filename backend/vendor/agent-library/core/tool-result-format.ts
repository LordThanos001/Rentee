import { applyEdits, format } from 'jsonc-parser';
import { getAgentLogger } from '../types/logger.ts';
import { isRecord } from '../util/type-guards.ts';

/**
 * Format JSON objects/arrays for line-based reads by changing only whitespace.
 * Preserve literal tokens, property order and duplicate keys. Non-JSON text,
 * invalid JSON and scalar roots remain unchanged.
 */
export function formatToolResultForStorage(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return raw;
  }

  try {
    // Validate strict JSON, but never serialize parsed values: numbers can lose precision.
    JSON.parse(trimmed);
  } catch {
    return raw;
  }

  try {
    return applyEdits(
      trimmed,
      format(trimmed, undefined, {
        tabSize: 2,
        insertSpaces: true,
        eol: '\n',
        insertFinalNewline: true,
        keepLines: false,
      }),
    );
  } catch {
    getAgentLogger().error('[ToolResultFormat] Formatting failed; preserving original result', {
      contentLength: raw.length,
    });
    return raw;
  }
}

/**
 * A searchable companion for long multiline JSON strings. The original JSON
 * stays authoritative; decoding text here does not change its schema or values.
 */
export function formatToolResultTextView(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) && !Array.isArray(parsed)) {
    return null;
  }

  const pending: Array<{ value: unknown; pointer: string }> = [{ value: parsed, pointer: '' }];
  const sections: string[] = [];
  while (pending.length > 0) {
    const item = pending.pop();
    if (!item) {
      break;
    }
    const { value, pointer } = item;
    if (typeof value === 'string') {
      if (value.length > 1_000 && value.includes('\n')) {
        sections.push(`## ${JSON.stringify(pointer)}\n\n${value}`);
      }
    } else if (isRecord(value) || Array.isArray(value)) {
      for (const [key, child] of Object.entries(value).reverse()) {
        const escaped = key.replace(/~/g, '~0').replace(/\//g, '~1');
        pending.push({ value: child, pointer: `${pointer}/${escaped}` });
      }
    }
  }
  if (sections.length === 0) {
    return null;
  }
  return `Decoded text fields from JSON. Headings identify JSON Pointer paths. Other fields remain in the original JSON file.\n\n${sections.join('\n\n')}\n`;
}
