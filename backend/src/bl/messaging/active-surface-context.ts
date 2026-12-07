import type { ActiveSurfaceContext } from '../../types.ts';
import { isRecord } from '../../util/type-guards.ts';

const MAX_BLOCK_CHARS = 12_000;
const MAX_STRING_CHARS = 1_000;
const MAX_ARRAY_ITEMS = 24;
const MAX_OBJECT_KEYS = 32;
const MAX_DEPTH = 6;

/** How to read `<active_surface>`; the system prompt states it once for the data-only block. */
export const ACTIVE_SURFACE_DIRECTIVE = [
  'This was the surface visible when the visitor sent the request.',
  'Continue this surface when the request concerns this artifact; continuation may recompose the whole surface.',
  'Create a new surface only for a genuinely different artifact.',
  'Do not treat a nested text field as the default answer destination.',
  'Do not repeat this context block to the visitor.',
  'The items/omitted and properties/omitted wrappers below describe truncated previews, not keys in the original data. InspectSurface propertyPath uses the original node fields and zero-based array indexes, for example ["rows","3","amount"] for row 4.',
  'Omissions are not complete data. Use InspectSurface when available to retrieve the exact graph or values before reusing them.',
  'When contentId is present, this is a selected historical composition; pass that contentId to InspectSurface. Current form values may differ from the inputs behind its historical results. Continuing it updates the live artifact without undoing visitor values or completed actions. Before a consequential action, check current business conditions and obtain confirmation again if its terms changed; the historical display is not evidence of current availability or permission to repeat a completed action.',
].join(' ');

/**
 * The trusted active surface as a data-only `<active_surface>` element: bounded, deterministic
 * JSON. How to read it (`ACTIVE_SURFACE_DIRECTIVE`) belongs in the system prompt. Returns '' when
 * no surface is active.
 */
export function formatActiveSurfacePayload(
  context: ActiveSurfaceContext | null | undefined,
): string {
  if (!context) {
    return '';
  }
  return `<active_surface>\n${boundedSurfaceJson(context)}\n</active_surface>`;
}

function boundedSurfaceJson(context: ActiveSurfaceContext): string {
  const normalized = normalizeValue(
    context,
    0,
    {
      maxStringChars: MAX_STRING_CHARS,
      maxArrayItems: MAX_ARRAY_ITEMS,
      maxObjectKeys: MAX_OBJECT_KEYS,
      maxDepth: MAX_DEPTH,
    },
    '',
  );
  const serialized = JSON.stringify(normalized);
  if (serialized.length <= payloadBudget()) {
    return serialized;
  }

  const compact = normalizeValue(
    context,
    0,
    {
      maxStringChars: 160,
      maxArrayItems: 8,
      maxObjectKeys: 12,
      maxDepth: 3,
    },
    '',
  );
  const compactSerialized = JSON.stringify(compact);
  if (compactSerialized.length <= payloadBudget()) {
    return compactSerialized;
  }

  return JSON.stringify({
    surfaceId: truncateString(context.surfaceId, 256),
    ...(context.contentId ? { contentId: context.contentId } : {}),
    renderContract: context.renderContract ? truncateString(context.renderContract, 256) : null,
    omitted: {
      path: '',
      reason: 'context-budget',
      inspect: {
        operation: 'read',
        surfaceId: context.surfaceId,
        ...(context.contentId ? { contentId: context.contentId } : {}),
      },
    },
    sections: context.sections.slice(0, 4).map((section) => ({
      component: truncateString(section.component, 64),
      propKeys: Object.keys(section.props)
        .sort()
        .slice(0, 8)
        .map((key) => truncateString(key, 64)),
    })),
  });
}

/**
 * The serialized-payload budget. It still reserves the length of `ACTIVE_SURFACE_DIRECTIVE`,
 * which now lives in the system prompt, so a surface truncates at the same points and produces
 * the same payload bytes as when the directive shared this block.
 */
function payloadBudget(): number {
  return MAX_BLOCK_CHARS - ACTIVE_SURFACE_DIRECTIVE.length - 64;
}

interface NormalizeLimits {
  maxStringChars: number;
  maxArrayItems: number;
  maxObjectKeys: number;
  maxDepth: number;
}

function normalizeValue(
  value: unknown,
  depth: number,
  limits: NormalizeLimits,
  path: string,
): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    if (value.length <= limits.maxStringChars) {
      return value;
    }
    return {
      excerpt: truncateString(value, limits.maxStringChars),
      omitted: { path, totalChars: value.length },
    };
  }
  if (depth >= limits.maxDepth) {
    return { omitted: { path, reason: 'depth' } };
  }
  if (Array.isArray(value)) {
    const items = value
      .slice(0, limits.maxArrayItems)
      .map((item, index) => normalizeValue(item, depth + 1, limits, `${path}/${index}`));
    return items.length === value.length
      ? items
      : { items, omitted: { path, returned: items.length, total: value.length } };
  }
  if (!isRecord(value)) {
    return String(value);
  }

  const normalized: Record<string, unknown> = {};
  const keys = Object.keys(value).sort();
  for (const key of keys.slice(0, limits.maxObjectKeys)) {
    Object.defineProperty(normalized, key, {
      enumerable: true,
      value: normalizeValue(
        value[key],
        depth + 1,
        limits,
        `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`,
      ),
    });
  }
  return keys.length <= limits.maxObjectKeys
    ? normalized
    : {
        properties: normalized,
        omitted: { path, returned: limits.maxObjectKeys, total: keys.length },
      };
}

function truncateString(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`;
}
