/**
 * `uiState` formatting.
 *
 * Renders the session's `uiState` StateTree node as a compact, delimited, key-sorted block. The
 * turn context carries this data-only payload in the user turn, and the system prompt states how
 * to read it (`UI_STATE_DIRECTIVE`), so the cached system prefix never changes with the state.
 */

import { isRecord } from '../../util/type-guards.ts';

/** Cap the block so a large data model can't blow the turn context. */
const MAX_UI_STATE_CHARS = 4000;

/** How to read `<ui_state>`: a snapshot from when the visitor sent the message. */
export const UI_STATE_DIRECTIVE =
  'Current UI state the user is interacting with (from the rendered interface, updated on field blur), as a snapshot from when the visitor sent the message; values may have changed since. Context only; do not echo it verbatim. Password and card values are withheld — absent means withheld, not blank.';

/**
 * The UI state as a data-only `<ui_state>` element: key-sorted, bounded JSON, without the reading
 * instruction, which belongs in the system prompt. Returns '' for an empty or unserializable value.
 */
export function formatUiStatePayload(value: unknown): string {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    return '';
  }
  let json: string;
  try {
    json = JSON.stringify(deepSortKeys(value));
  } catch {
    return '';
  }
  if (json.length > MAX_UI_STATE_CHARS) {
    json = `${json.slice(0, MAX_UI_STATE_CHARS)}…(truncated)`;
  }
  return ['<ui_state>', json, '</ui_state>'].join('\n');
}

/** Stable serialization — sort object keys recursively so equal state yields
 *  an identical block regardless of write order (cache-friendly, testable). */
function deepSortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(deepSortKeys);
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, deepSortKeys(value[key])]),
    );
  }
  return value;
}
