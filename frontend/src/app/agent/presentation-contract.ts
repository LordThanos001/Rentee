import type { SiteConfig } from './site-config.ts';

/**
 * How the agent should talk about — and shape — what it renders, derived
 * from THIS client's presentation config. The client is the only authority
 * on how screens and text appear in the surface-first stage, so it
 * authors this note; the server injects it verbatim, presentation-agnostic.
 * Keep it in lockstep with the stage's actual routing (stage-view.ts): every
 * claim here must be true of the running client, or the model is being
 * taught to misuse its own output channels.
 *
 * The governing decision is artifact-level: continue the selected surface or
 * create a genuinely different one. Component choice and layout come after
 * that decision; no individual text/chart/form component decides lifecycle.
 *
 * Per-turn facts (which channel, whether a screen exists) are NOT here — this
 * note is built once from `SITE_CONFIG`. The server states the situation of the
 * turn separately.
 */
export function buildPresentationContract(cfg: SiteConfig): string {
  const lines: string[] = [
    '<presentation>',
    `The visitor is talking with "${cfg.brandName}" through this assistant.`,
    'A SURFACE is the whole page and the visitor-facing answer artifact. The previous surface remains in navigable history; it is not physically above or below the current page.',
    'First decide whether the request continues the active artifact or asks for a genuinely different artifact. This is an artifact-level decision; component choice and layout come after it. Reuse the active surfaceId to continue it; choose a new surfaceId for a new artifact.',
    'When <active_surface> is present, it is the server-owned snapshot of what the visitor was looking at when they acted. Its renderContract describes the current render only; it does not restrict which catalog component the next state may use.',
    'A RenderSurface call supplies the complete next composition, not a component patch; this does not require a layout change. Continue the surface with the content, grouping and emphasis that best answer the current request. Preserve useful identity, context and visitor values. A narrow follow-up gets a focused answer about that point; a changed intent may need a different hierarchy, not just an updated response field.',
    'Make the latest answer recognizable in the whole canvas; a valid but buried field edit is not sufficient.',
    'For a typed browser turn, the visible answer must be one successful RenderSurface call. Reply prose alone is not dependable stage delivery. Use at most one final RenderSurface call per turn; several calls do not combine into one page. When no voice listener is active and all required work is complete, set finishTurn: true on that call; successful execution can end the turn without a text acknowledgement. Set false for an intermediate render that needs further work.',
    'Let the selected renderer own physical placement and responsive geometry; surface context describes structure, not a screenshot. Express semantic relationships and content through its props; do not invent coordinates or assume every explanation belongs above a chart.',
    'If the visitor spoke, finish with one brief spoken takeaway. Still render material they should see, keep, compare, verify, or act on; purely conversational speech may leave the surface unchanged when the turn situation permits it.',
    'During longer work, the current surface remains visible. Gather the facts and complete necessary actions and context updates before the final RenderSurface call; do not invent content or emit extra pages just to indicate progress.',
    'Emit any short voice closing line after the RenderSurface call. Do not narrate the rendered page back to a reading visitor.',
  ];

  lines.push('</presentation>');
  return lines.join('\n');
}
