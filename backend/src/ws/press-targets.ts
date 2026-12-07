/**
 * Builtin controls that immediately send a conversation message, read from their props.
 * Composer-only field edits and selections are deliberately absent: this HTTP adapter
 * cannot stage a browser draft and must not turn those interactions into model calls.
 *
 * Deliberately not a `ComponentContract` field — agents extend that type, and nothing about
 * authoring a screen should depend on this.
 */

import { isRecord } from '../util/type-guards.ts';

export interface PressTarget {
  caption: string;
  /** Declared action this control dispatches, or null when it sends a plain message. */
  action: string | null;
  context?: Record<string, unknown>;
  /** Message text the press produces. Defaults to the action name, as `api.dispatch` sends. */
  message?: string;
  /** Set when the control is on screen but not pressable, with the reason. */
  unavailable?: string;
}

type Projection = (props: Record<string, unknown>) => PressTarget[];

function records(props: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const value = props[key];
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

// A block button sends its `intent` as an ordinary message: `useSendIntent`, not `dispatch`.
const textBlock: Projection = (props) =>
  records(props, 'blocks').flatMap((block) => {
    const { label, intent } = block;
    if (block['type'] !== 'button' || typeof label !== 'string' || !label) {
      return [];
    }
    if (typeof intent !== 'string' || !intent) {
      return [];
    }
    return [{ caption: label, action: null, message: intent }];
  });

export const PRESS_TARGETS: Record<string, Projection> = {
  TextBlock: textBlock,
};
