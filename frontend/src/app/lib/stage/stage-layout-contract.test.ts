import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

async function source(path: string): Promise<string> {
  return readFile(new URL(path, import.meta.url), 'utf8');
}

describe('stage layout contract', () => {
  it('gives every stage view one page column inside the safe page area', async () => {
    const [shell, css] = await Promise.all([
      source('./StageLayout.tsx'),
      source('./stage-effects.css'),
    ]);
    assert.match(shell, /data-stage-page/);
    assert.match(css, /\.stage-workspace\s*\{\s*container: canvas \/ inline-size;/);
    assert.match(css, /@container canvas[^}]*\.stage-page\s*\{\s*padding-inline:/);
    assert.doesNotMatch(shell, /stage-page[^"\n]*md:px-/);
    assert.match(
      shell,
      /<div className="mx-auto w-full max-w-container-content">\s*<StageCanvasTransition pageKey=\{stage\.view\.key\}>\s*<StagePage/,
      'surface, text, process and loading views share the one page column',
    );
    assert.equal(shell.match(/max-w-container-content/g)?.length, 1);
  });

  it('keeps prose measure inside prose renderers', async () => {
    const [textPage, textBlock] = await Promise.all([
      source('./TextPage.tsx'),
      source('../a2ui/builtin-catalog/TextBlock.tsx'),
    ]);
    assert.match(textPage, /max-w-prose/);
    assert.match(textBlock, /max-w-prose/);
    assert.doesNotMatch(textPage, /mx-auto/, 'a text answer starts on the page column edge');
  });

  it('keeps native canvas scrolling thin with a stable gutter', async () => {
    const [shell, css] = await Promise.all([
      source('./StageLayout.tsx'),
      source('./stage-effects.css'),
    ]);
    assert.match(shell, /stage-canvas h-full overflow-y-auto overflow-x-hidden/);
    assert.match(
      css,
      /\.stage-canvas\s*\{\s*scrollbar-width: thin;\s*scrollbar-gutter: stable;\s*scrollbar-color: hsl\(var\(--muted-foreground\)\) transparent;/,
    );
  });

  it('omits quick-question chips while keeping activity and voice controls', async () => {
    const dock = await source('./StageDock.tsx');
    assert.doesNotMatch(
      dock,
      /stage-dock-guidance|grid h-11|showChips|chips\.map|onClick=\{\(\) => onChipSelect/,
    );
    assert.match(dock, /const activityContent = voiceActive \? null : activity;/);
    assert.match(dock, /\{activityContent\}/);
    assert.match(dock, /<StageOmnibox/);
    assert.match(dock, /voiceLine=\{voiceActive \? narration : null\}/);
  });

  it('bounds one dock backdrop to the current composer or waveform edge', async () => {
    const [dock, omnibox, css] = await Promise.all([
      source('./StageDock.tsx'),
      source('./StageOmnibox.tsx'),
      source('./stage-effects.css'),
    ]);
    assert.match(dock, /querySelector<HTMLElement>\('\[data-dock-backdrop-edge\]'\)/);
    assert.match(dock, /edge\.getBoundingClientRect\(\)\.top - bounds\.top/);
    assert.match(dock, /observer\.observe\(edge, \{ box: 'border-box' \}\)/);
    assert.match(dock, /\[onHeightChange, voiceActive\]/);
    assert.match(omnibox, /data-dock-backdrop-edge className="stage-voice/);
    assert.match(omnibox, /data-dock-backdrop-edge className="flex items-end gap-2.5"/);
    assert.match(
      css,
      /\.stage-dock-backdrop\s*\{[^}]*top: var\(--stage-dock-backdrop-top, 0px\);[^}]*bottom: 0;/,
    );
    assert.doesNotMatch(css, /\.stage-dock-backdrop\s*\{[^}]*height:/);
    assert.doesNotMatch(omnibox + css, /stage-voice-backdrop/);
  });

  it('sends a dispatched reply label separately from its stable action metadata', async () => {
    const [renderer, context] = await Promise.all([
      source('../a2ui/SurfaceRenderer.tsx'),
      source('../a2ui/surface-context.ts'),
    ]);
    assert.match(
      context,
      /dispatch\(name: string, context: Record<string, unknown>, label\?: string\)/,
    );
    assert.match(
      renderer,
      /name === EXPLORE_CONTENT_ACTION \? intl\.formatMessage\(messages\.tellMeMore\) : label/,
    );
    assert.match(renderer, /sendAction\(name, context, visibleLabel\)/);
    assert.match(
      renderer,
      /instruction: str\(label\)\.trim\(\) \|\| intl\.formatMessage\(messages\.submit\)/,
    );
    assert.match(renderer, /metadata: \{ a2uiAction: \{ surfaceId, name, context \} \}/);
  });

  it('aligns the logo header and page with one responsive gutter rule', async () => {
    const [header, css] = await Promise.all([
      source('./StageHeader.tsx'),
      source('./stage-effects.css'),
    ]);
    assert.match(header, /<header className="stage-header /);
    assert.doesNotMatch(header, /<header className="[^"\n]*(max-w-|mx-auto|\bpx-(5|20)\b)/);
    assert.match(css, /\.stage-header,\s*\.stage-page\s*\{\s*padding-inline: 5rem;/);
    assert.match(
      css,
      /@container canvas \(max-width: 50rem\)\s*\{\s*\.stage-header,\s*\.stage-page\s*\{\s*padding-inline: 1\.25rem 2\.5rem;/,
    );
  });

  it('keeps transition ownership on surface identity, with inaccessible outgoing content', async () => {
    const [shell, transition, css] = await Promise.all([
      source('./StageLayout.tsx'),
      source('./StageCanvasTransition.tsx'),
      source('./stage-effects.css'),
    ]);
    assert.match(shell, /<StageCanvasTransition pageKey=\{stage.view.key\}/);
    assert.match(transition, /<CanvasPage key=\{pageKey\}/);
    assert.match(transition, /mode="popLayout"/);
    assert.match(
      transition,
      /useLayoutEffect\([\s\S]*?pageRef.current.inert = !present;[\s\S]*?\[present\]/,
    );
    assert.match(transition, /aria-hidden=\{!present \|\| undefined\}/);
    assert.match(transition, /duration: reducedMotion \? 0 : 0.22/);
    assert.match(css, /\.stage-canvas-page\[data-exiting\] \{\s*pointer-events: none;/);
    assert.doesNotMatch(shell + css, /stage-glimmband|stage-band-sweep/);
  });

  it('reveals only mounted top-level composition blocks and honors reduced motion', async () => {
    const css = await source('./stage-effects.css');
    assert.match(
      css,
      /\.stage-surface > \.a2ui-composition > \* \{\s*animation: stage-block-reveal 180ms ease-out;/,
    );
    assert.match(css, /\.stage-surface \.animate-fadeUp \{\s*animation: none;/);
    assert.match(
      css,
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.stage-surface > \.a2ui-composition > \*/,
    );
    assert.match(css, /\.stage-canvas-page\[data-exiting\] \{\s*visibility: hidden;/);
  });
});
