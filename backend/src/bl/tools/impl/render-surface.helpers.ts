/**
 * Pure helpers for the generic surface tools. Contract-agnostic: every function takes
 * the contract (and catalog id) as parameters — contract instances live in
 * `src/surfaces/index.ts`, never here. Kept standalone (no barrel imports) so the
 * logic is unit-testable without the ToolModel graph.
 */
import { A2UI_EVENT_NAMES } from '../../../../vendor/agentplace-a2ui/event-names.ts';
import {
  validateComponentProps,
  type ComponentContract,
  type FallbackLocalization,
} from '../../../../vendor/agentplace-a2ui/contract-schema.ts';
import { isRecord } from '../../../util/type-guards.ts';
import { setAtPointer } from '../../../../vendor/agentplace-a2ui/data-model.ts';
import { stripProviderCitationMarkers } from '../../../../../shared/provider-citations.ts';
import { normalizeContractProps } from '../../builtin-catalog/prop-normalization.ts';

export interface RenderSurfaceInput {
  surfaceId: string;
  toolCallId?: string;
  contract: ComponentContract;
  catalogId: string;
  props: Record<string, unknown>;
  localization?: FallbackLocalization;
}

export interface SurfaceEvent {
  name: string;
  value: unknown;
}

export type BuildSurfaceEventsResult =
  | { ok: true; events: SurfaceEvent[]; fallbackMarkdown: string }
  | { ok: false; error: string };

/** Validate + build the two AG-UI CUSTOM events for one static-generative
 *  surface. Default: a single custom-component root the agent picks and
 *  fills; a contract's `compose` hook may expand the call into a multi-node
 *  tree instead (e.g. SectionStack → Column + section children). */
export function buildSurfaceEvents(input: RenderSurfaceInput): BuildSurfaceEventsResult {
  const problems = [
    ...validateComponentProps(input.contract, input.props),
    ...(input.contract.validateProps ? input.contract.validateProps(input.props) : []),
  ];
  if (problems.length > 0) {
    return { ok: false, error: `Cannot render ${input.contract.component}: ${problems.join(' ')}` };
  }

  const props = input.props;

  const fallbackMarkdown = stripProviderCitationMarkers(
    input.contract.fallbackTemplate?.(props, input.localization) ||
      deriveFallbackMarkdown(input.contract.component, props),
  );

  const components = input.contract.compose
    ? input.contract.compose(props)
    : [{ ...props, id: 'root', component: input.contract.component }];

  const events: SurfaceEvent[] = [
    {
      name: A2UI_EVENT_NAMES.createSurface,
      value: {
        surfaceId: input.surfaceId,
        catalogId: input.catalogId,
        fallbackMarkdown,
      },
    },
    {
      name: A2UI_EVENT_NAMES.updateComponents,
      value: {
        surfaceId: input.surfaceId,
        components,
        ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      },
    },
  ];
  return { ok: true, events, fallbackMarkdown };
}

/**
 * Render seeds initialize missing surface values, including nested fields. Existing
 * values (even null, false, empty strings or arrays) are visitor state, not defaults.
 * Pointer-form entries update root stage data; they cannot replace saved surface values.
 */
export function mergeSeedIntoUiState(
  current: unknown,
  surfaceId: string,
  dataModel: Record<string, unknown>,
): Record<string, unknown> {
  const before = isRecord(current) ? current : {};
  const surfaceSeed: Record<string, unknown> = {};
  let doc = before;
  for (const [key, value] of Object.entries(dataModel)) {
    if (key.startsWith('/')) {
      const next = setAtPointer(doc, key, value);
      doc = isRecord(next) ? next : doc;
    } else {
      Object.defineProperty(surfaceSeed, key, { value, enumerable: true, configurable: true });
    }
  }
  if (Object.keys(surfaceSeed).length > 0) {
    const surfaces = isRecord(doc.surfaces) ? doc.surfaces : {};
    doc = {
      ...doc,
      surfaces: {
        ...surfaces,
        [surfaceId]: withMissingDefaults(surfaces[surfaceId], surfaceSeed),
      },
    };
  }
  if (Object.hasOwn(before, 'surfaces')) {
    doc = { ...doc, surfaces: withMissingDefaults(before.surfaces, doc.surfaces) };
  }
  return doc;
}

function withMissingDefaults(current: unknown, defaults: unknown): unknown {
  if (current === undefined) {
    return defaults;
  }
  if (!isRecord(current) || !isRecord(defaults)) {
    return current;
  }
  const filled = Object.fromEntries(
    Object.entries(defaults).map(([key, value]) => [
      key,
      withMissingDefaults(Object.hasOwn(current, key) ? current[key] : undefined, value),
    ]),
  );
  return { ...current, ...filled };
}

export interface SplitToolInputResult {
  surfaceId: string;
  /** Every contract prop present in the flat tool input. */
  props: Record<string, unknown>;
  /** Seeds `/surfaces/{surfaceId}` in the session's uiState data model. */
  dataModel: Record<string, unknown> | undefined;
}

const STRAY_SURROGATE_PAIR = /(?<!\\)\\u(d[89ab][0-9a-f]{2})\\u(d[c-f][0-9a-f]{2})/gi;
const STRAY_UNICODE_ESCAPE = /(?<!\\)\\u([0-9a-f]{4})/gi;

/**
 * Decode `\uXXXX` escape sequences that survived JSON parsing as literal text.
 *
 * Models occasionally over-escape non-ASCII characters when authoring tool-call
 * JSON — the argument source carries `\\u00a3` where `£` was meant, so the
 * parsed string holds the six characters `\u00a3` instead of `£`. Surface
 * strings are visitor-facing prose, so the stray sequence would reach the
 * screen, the markdown fallback, and the spoken summary verbatim.
 *
 * Conservative by construction: surrogate pairs decode together, a lone
 * surrogate or invalid hex stays as written, and a sequence preceded by a
 * backslash stays as written (the author escaped it deliberately). Prose that
 * intends to DISPLAY an escape sequence is mis-decoded — accepted, because
 * surfaces are prose-register and that intent is far rarer than the defect.
 */
function decodeStrayUnicodeEscapes(text: string): string {
  if (!text.includes('\\u')) {
    return text;
  }
  const paired = text.replace(STRAY_SURROGATE_PAIR, (_match, high: string, low: string) =>
    String.fromCharCode(Number.parseInt(high, 16), Number.parseInt(low, 16)),
  );
  return paired.replace(STRAY_UNICODE_ESCAPE, (match, hex: string) => {
    const code = Number.parseInt(hex, 16);
    if (code >= 0xd800 && code <= 0xdfff) {
      return match;
    }
    return String.fromCharCode(code);
  });
}

function decodeStrayUnicodeEscapesDeep(value: unknown): unknown {
  if (typeof value === 'string') {
    return decodeStrayUnicodeEscapes(value);
  }
  if (Array.isArray(value)) {
    return value.map(decodeStrayUnicodeEscapesDeep);
  }
  if (isRecord(value)) {
    return decodeRecordStrings(value);
  }
  return value;
}

/** Apply {@link decodeStrayUnicodeEscapes} to every string in a record tree.
 *  Used for the final tool input and for streamed partial input alike, so a
 *  screen never shows a stray escape even transiently. */
export function decodeRecordStrings(value: Record<string, unknown>): Record<string, unknown> {
  const decoded: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    decoded[key] = decodeStrayUnicodeEscapesDeep(entry);
  }
  return decoded;
}

/** Divide a flat per-component tool input into the shared authoring params
 *  plus the contract's own props (every contract prop key present on the
 *  input, regardless of the reserved shared param names). Props are repaired
 *  by `normalizeContractProps`, then display-bound strings are normalized via
 *  {@link decodeStrayUnicodeEscapes}; `surfaceId`
 *  is identity, never rewritten. */
export function splitToolInput(
  contract: ComponentContract,
  input: Record<string, unknown>,
): SplitToolInputResult {
  const authored: Record<string, unknown> = {};
  for (const name of Object.keys(contract.props)) {
    if (name in input) {
      authored[name] = input[name];
    }
  }
  const props = decodeRecordStrings(normalizeContractProps(contract, authored));
  const surfaceId = typeof input['surfaceId'] === 'string' ? input['surfaceId'] : '';
  const dataModel = isRecord(input['dataModel'])
    ? decodeRecordStrings(input['dataModel'])
    : undefined;
  return { surfaceId, props, dataModel };
}

/**
 * Last-resort text projection for a contract with no `fallbackTemplate`.
 *
 * The projection is authored on the contract, never asked of the model: a
 * per-render `fallbackMarkdown` param made it write a second prose copy of the
 * screen it had just composed, before the tool call could complete, and so
 * directly on the path to first audio.
 *
 * Deliberately plain: scalars listed, arrays counted, nothing invented. A
 * contract that cares how it reads on SMS or voice supplies a `fallbackTemplate`
 * — this is the floor that keeps a missing one from being silence.
 */
function deriveFallbackMarkdown(component: string, props: Record<string, unknown>): string {
  const heading = props.highlight ?? props.question ?? props.title;
  const title = typeof heading === 'string' ? heading : component;
  const lines = title ? [`# ${title}`] : [];
  for (const [key, value] of Object.entries(props)) {
    if (['title', 'highlight', 'question'].includes(key) || value === undefined || value === null) {
      continue;
    }
    if ((key === 'body' || key === 'subtitle') && 'message' in props) continue;
    if (key === 'description' && 'explanation' in props) continue;
    if (['message', 'explanation'].includes(key) && typeof value === 'string') {
      if (value) lines.push(value);
    } else if (Array.isArray(value)) {
      lines.push(`- ${key}: ${value.length} item${value.length === 1 ? '' : 's'}`);
    } else if (typeof value !== 'object') {
      lines.push(`- ${key}: ${String(value)}`);
    }
  }
  return lines.join('\n');
}
