import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

async function source(path: string): Promise<string> {
  const content = await readFile(new URL(path, import.meta.url), 'utf8');
  return path.endsWith('.css') ? content.replace(/\s+/g, ' ') : content;
}
const mobileQuery =
  '@media (pointer: coarse) and (max-width: 767px), (pointer: coarse) and (max-width: 1023px) and (max-height: 500px)';

describe('mobile document-scroll layout contract (not browser pixel tests)', () => {
  it('scopes the variant to compact touch layouts including phone landscape', async () => {
    const css = await source('./stage-effects.css');
    assert.ok(css.includes(mobileQuery));
  });

  it('keeps one document scroller through keyboard open and close', async () => {
    const css = (await source('./stage-effects.css')).split(mobileQuery)[1];
    assert.match(
      css,
      /display: block;\s*height: auto;\s*min-height: 100svh;\s*overflow: visible;\s*transform: none;/,
    );
    assert.match(css, /overflow-x: clip;\s*overflow-y: visible;/);
    assert.doesNotMatch(css, /\.stage:not\(\[data-keyboard-compact/);
    assert.doesNotMatch(css, /overflow-y: auto|overflow-y: hidden|height: 100dvh/);
  });

  it('keeps all persistent controls outside containing-block traps', async () => {
    const css = (await source('./stage-effects.css')).split(mobileQuery)[1];
    assert.match(css, /\.stage-frame,\s*\.stage-workspace\s*\{[\s\S]*?container-type: normal;/);
    for (const name of [
      'stage-dock',
      'stage-floating-notice',
      'stage-turn-rail',
      'stage-activity-panel',
    ]) {
      assert.match(css, new RegExp(`\\.stage \\.${name} \\{\\s*position: fixed;`));
    }
    assert.match(css, /bottom: var\(--stage-mobile-bottom-clearance\)/);
    assert.match(css, /safe-area-inset-left/);
    assert.match(css, /safe-area-inset-right/);
  });

  it('retains the bounded desktop workspace and viewport-aware keyboard geometry', async () => {
    const base = (await source('./stage-effects.css')).split(mobileQuery)[0];
    assert.match(
      base,
      /\.stage \{\s*display: grid;\s*height: var\(--stage-viewport-height, 100dvh\);/,
    );
    assert.match(base, /transform: var\(--stage-viewport-transform, none\)/);
    assert.match(base, /\.stage-canvas \{\s*scrollbar-width: thin;/);
    assert.match(base, /\.stage-frame \{\s*container: stage \/ inline-size;/);
  });

  it('selects the actual scroller and keeps extra clearance for keyboard and Activity', async () => {
    const shell = await source('./StageLayout.tsx');
    assert.match(
      shell,
      /getComputedStyle\(canvas\)\.overflowY === 'visible'[\s\S]*?window\.scrollTo\(0, 0\)[\s\S]*?else[\s\S]*?canvas\?\.scrollTo\(0, 0\)/,
    );
    assert.match(shell, /var\(--stage-mobile-bottom-clearance, 0px\)/);
    assert.equal((shell.match(/className="stage-floating-notice/g) ?? []).length, 1);
    assert.doesNotMatch(shell, /viewUpdatedAnswer|detachedAfterOutput/);
  });

  it('does not paint a fixed strip over the browser edge', async () => {
    const [html, shell] = await Promise.all([
      source('../../../../static/index.html'),
      source('./StageLayout.tsx'),
    ]);
    assert.doesNotMatch(html + shell, /id="edge-tint"|getElementById\('edge-tint'\)/);
    assert.match(html, /viewport-fit=cover/);
  });
});
