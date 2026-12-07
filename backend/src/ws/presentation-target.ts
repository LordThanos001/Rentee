import { isRecord } from '../util/type-guards.ts';
import type { ActiveSurfaceContext } from '../types.ts';

const MAX_SURFACE_ID_CHARS = 256;

export type PresentationTargetParseResult =
  | { status: 'absent' }
  | { status: 'accepted'; surfaceId: string; contentId?: string }
  | { status: 'rejected'; reason: 'invalid-shape' | 'oversized' };

export type PresentationTargetResolution =
  | { status: 'absent'; activeSurface: null }
  | { status: 'accepted'; surfaceId: string; activeSurface: ActiveSurfaceContext }
  | {
      status: 'rejected';
      reason: 'invalid-shape' | 'oversized' | 'unknown-or-empty';
      surfaceId?: string;
      activeSurface: null;
    };

/** Parse the browser's bounded surface identity without accepting structure or props. */
export function parsePresentationTarget(value: unknown): PresentationTargetParseResult {
  if (value === undefined || value === null) {
    return { status: 'absent' };
  }
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => key !== 'surfaceId' && key !== 'contentId')
  ) {
    return { status: 'rejected', reason: 'invalid-shape' };
  }
  const surfaceId = value['surfaceId'];
  if (typeof surfaceId !== 'string' || surfaceId.trim().length === 0) {
    return { status: 'rejected', reason: 'invalid-shape' };
  }
  if (surfaceId.length > MAX_SURFACE_ID_CHARS) {
    return { status: 'rejected', reason: 'oversized' };
  }
  const contentId = value.contentId;
  if (contentId !== undefined && (typeof contentId !== 'string' || !contentId.trim())) {
    return { status: 'rejected', reason: 'invalid-shape' };
  }
  if (typeof contentId === 'string' && contentId.length > MAX_SURFACE_ID_CHARS) {
    return { status: 'rejected', reason: 'oversized' };
  }
  return { status: 'accepted', surfaceId, ...(typeof contentId === 'string' ? { contentId } : {}) };
}

/** Resolve browser-authored identity immediately into a server-owned immutable turn target. */
export function resolvePresentationTarget(
  value: unknown,
  resolveSurface: (surfaceId: string, contentId?: string) => ActiveSurfaceContext | null,
): PresentationTargetResolution {
  const parsed = parsePresentationTarget(value);
  if (parsed.status === 'absent') {
    return { status: 'absent', activeSurface: null };
  }
  if (parsed.status === 'rejected') {
    return { ...parsed, activeSurface: null };
  }
  const activeSurface = resolveSurface(parsed.surfaceId, parsed.contentId);
  if (!activeSurface) {
    return {
      status: 'rejected',
      reason: 'unknown-or-empty',
      surfaceId: parsed.surfaceId,
      activeSurface: null,
    };
  }
  return { status: 'accepted', surfaceId: parsed.surfaceId, activeSurface };
}
