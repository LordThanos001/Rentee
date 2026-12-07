/**
 * Read-only projections of a live surface for context and render occupancy.
 * They do not decide which components belong in the next composition.
 */

import type { ReducedSurface } from '../../vendor/agentplace-a2ui/surface-reduction.ts';
import type { A2uiComponentNode } from '../../vendor/agentplace-a2ui/types.ts';
import { surfaceIsStructurallyPopulated } from '../../vendor/agentplace-a2ui/walker.ts';
import type { SurfaceSnapshot } from '../types.ts';
import { isRecord } from '../util/type-guards.ts';

const ROOT_NODE_ID = 'root';

/** Flat graph preserves descendants, node identities and binding paths without layout assumptions. */
export function surfaceNodes(surface: ReducedSurface | undefined): A2uiComponentNode[] {
  return surface ? structuredClone([...surface.components.values()]) : [];
}

/**
 * Every section currently composed on `surface`, in screen order, shaped as
 * render sections (`{ component, props }`).
 */
export function sectionsOnScreen(
  surface: ReducedSurface | undefined,
): Array<{ component: string; props: Record<string, unknown> }> {
  const root = surface?.components.get(ROOT_NODE_ID);
  if (!surface || !root || !Array.isArray(root.children)) {
    return [];
  }
  const sections: Array<{ component: string; props: Record<string, unknown> }> = [];
  for (const childId of root.children) {
    if (typeof childId !== 'string') {
      continue;
    }
    const node = surface.components.get(childId);
    if (!node) {
      continue; // a dangling id — a skeleton, nothing to preserve
    }
    sections.push({ component: node.component, props: nodeToProps(node) });
  }
  return sections;
}

/**
 * Everything visible on `surface`, in screen order — like `sectionsOnScreen`,
 * plus the shape that function deliberately ignores: a default render's single
 * root node with no `children` (what `buildSurfaceEvents` emits without a
 * compose hook — a screen rendered as one bare component).
 */
export function visibleSections(
  surface: ReducedSurface | undefined,
): Array<{ component: string; props: Record<string, unknown> }> {
  const sections = sectionsOnScreen(surface);
  if (sections.length > 0) {
    return sections;
  }
  const root = surface?.components.get(ROOT_NODE_ID);
  if (!root || Array.isArray(root.children)) {
    return sections;
  }
  return [{ component: root.component, props: nodeToProps(root) }];
}

export function snapshotSurface(
  surface: ReducedSurface | undefined,
  renderContract: string | null = null,
): SurfaceSnapshot {
  return {
    isPopulated: surfaceIsStructurallyPopulated(surface),
    ...(surface?.toolCallId ? { toolCallId: surface.toolCallId } : {}),
    renderContract,
    sections: sectionsOnScreen(surface),
    visibleSections: visibleSections(surface),
  };
}

/** A composed node carries its props flattened alongside `id`/`component`;
 *  a section wants them back under `props`. */
function nodeToProps(node: A2uiComponentNode): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  if (!isRecord(node)) {
    return props;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'id' || key === 'component' || key === 'children') {
      continue;
    }
    props[key] = value;
  }
  return props;
}
