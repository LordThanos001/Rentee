import assert from 'node:assert';
import { describe, it } from 'node:test';
import type { A2uiComponentNode } from '../../vendor/agentplace-a2ui/types.ts';
import type { ReducedSurface } from '../../vendor/agentplace-a2ui/surface-reduction.ts';
import {
  buildVoiceScreen,
  createAttachmentVoiceScreenSource,
  type VoiceScreen,
} from './voice-screen.ts';
import { CHART } from '../bl/builtin-catalog/chart.ts';
import { TEXT_BLOCK } from '../bl/builtin-catalog/text-block.ts';

function structured(title: string): VoiceScreen {
  return {
    kind: 'structured',
    sections: [{ component: 'Card', props: { title } }],
    values: {},
    isSensitive: () => false,
  };
}

describe('createAttachmentVoiceScreenSource', () => {
  it('reprojects retained chart data through its contract without rewriting saved fallback text', () => {
    const chart = {
      component: 'Chart',
      props: {
        chartType: 'bar',
        title: 'Sales',
        description: 'Illustrative data. Units sold.',
        categories: ['January', 'February'],
        series: [{ label: 'Units sold', values: [24, 31] }],
      },
    };
    const saved: VoiceScreen = {
      kind: 'structured',
      sections: [chart, { component: 'TextBlock', props: { body: 'Data is provisional.' } }],
      values: {},
      fallbackMarkdown: '| Category | Units sold |\n| --- | --- |\n| January | 24 |',
    };
    const source = createAttachmentVoiceScreenSource({
      contracts: { Chart: CHART, TextBlock: TEXT_BLOCK },
      resolveSurface: () => saved,
    });
    source.update({ kind: 'surface', surfaceId: 'chart', contentId: 'old-chart' });
    const result = source.read();
    assert.ok(result?.kind === 'structured');
    assert.match(result.fallbackMarkdown ?? '', /Bar chart/);
    assert.match(result.fallbackMarkdown ?? '', /January: Units sold: 24/);
    assert.match(result.fallbackMarkdown ?? '', /February: Units sold: 31/);
    assert.match(result.fallbackMarkdown ?? '', /Illustrative data/);
    assert.match(result.fallbackMarkdown ?? '', /Data is provisional/);
    assert.doesNotMatch(result.fallbackMarkdown ?? '', /\|/);
    assert.match(saved.fallbackMarkdown ?? '', /\| January \| 24/);
    saved.fallbackMarkdown = undefined;
    const sensitive = source.read();
    assert.ok(sensitive?.kind === 'structured');
    assert.equal(sensitive.fallbackMarkdown, undefined, 'withheld content stays withheld');
  });

  it('keeps historical identity in screen reads and forwarded questions', () => {
    const source = createAttachmentVoiceScreenSource({
      contracts: {},
      resolveSurface: (_surfaceId, contentId) => structured(contentId ?? 'latest'),
    });
    source.update({ kind: 'surface', surfaceId: 'surface-1', contentId: 'old-answer' });
    assert.deepStrictEqual(source.presentationTarget(), {
      surfaceId: 'surface-1',
      contentId: 'old-answer',
    });
    const screen = source.read();
    assert.ok(screen?.kind === 'structured');
    assert.deepStrictEqual(screen.sections, structured('old-answer').sections);
    assert.deepStrictEqual(
      source.update({ kind: 'surface', surfaceId: 'surface-1', contentId: 42 }),
      {
        status: 'rejected',
        reason: 'invalid-shape',
      },
    );
    assert.strictEqual(source.read(), null);
  });
  it('keeps selection local and resolves surface state fresh on every read', () => {
    let title = 'First value';
    const source = createAttachmentVoiceScreenSource({
      contracts: {},
      resolveSurface: (surfaceId) => (surfaceId === 'surface-1' ? structured(title) : null),
    });

    assert.deepStrictEqual(source.update({ kind: 'surface', surfaceId: 'surface-1' }), {
      status: 'updated',
    });
    assert.deepStrictEqual(source.presentationTarget(), { surfaceId: 'surface-1' });
    const first = source.read();
    assert.strictEqual(first?.kind, 'structured');
    if (first?.kind === 'structured') {
      assert.deepStrictEqual(first.sections, structured('First value').sections);
    }
    title = 'Updated value';
    const updated = source.read();
    assert.strictEqual(updated?.kind, 'structured');
    if (updated?.kind === 'structured') {
      assert.deepStrictEqual(updated.sections, structured('Updated value').sections);
    }
  });

  it('accepts bounded visible text and explicit clearing', () => {
    const source = createAttachmentVoiceScreenSource({ contracts: {}, resolveSurface: () => null });
    assert.deepStrictEqual(source.update({ kind: 'text', text: '  Visible answer  ' }), {
      status: 'updated',
    });
    assert.deepStrictEqual(source.read(), { kind: 'text', text: 'Visible answer' });
    assert.deepStrictEqual(source.update(null), { status: 'cleared' });
    assert.strictEqual(source.read(), null);
    assert.strictEqual(source.presentationTarget(), undefined);
  });

  it('holds a not-yet-resolvable surface intent and starts answering when it renders', () => {
    let rendered = false;
    const source = createAttachmentVoiceScreenSource({
      contracts: {},
      resolveSurface: (surfaceId) =>
        surfaceId === 'surface-1' && rendered ? structured('Landed') : null,
    });
    assert.deepStrictEqual(source.update({ kind: 'surface', surfaceId: 'surface-1' }), {
      status: 'updated',
    });
    assert.strictEqual(source.read(), null, 'nothing resolves before the render lands');
    rendered = true;
    assert.strictEqual(source.read()?.kind, 'structured', 'the same intent self-heals');
  });

  it('clears rather than retaining stale context after invalid selections', () => {
    const source = createAttachmentVoiceScreenSource({
      contracts: {},
      resolveSurface: (surfaceId) => (surfaceId === 'surface-1' ? structured('Known') : null),
    });
    source.update({ kind: 'surface', surfaceId: 'surface-1' });
    source.update({ kind: 'text', text: 'Known text' });
    assert.deepStrictEqual(source.update({ kind: 'text', text: 'x'.repeat(4_001) }), {
      status: 'rejected',
      reason: 'oversized',
    });
    assert.strictEqual(source.read(), null);
  });
});

describe('buildVoiceScreen', () => {
  it('preserves provisional render state even before the first component arrives', () => {
    const surface: ReducedSurface = {
      surfaceId: 'chart',
      catalogId: 'catalog',
      previewToolCallId: 'render-chart',
      components: new Map(),
    };
    assert.equal(buildVoiceScreen(surface, null, 'chart')?.isPreview, true);
    surface.components.set('root', {
      id: 'root',
      component: 'Chart',
      categories: ['Jan', 'Feb', 'Mar'],
    });
    assert.equal(buildVoiceScreen(surface, null, 'chart')?.isPreview, true);
    delete surface.previewToolCallId;
    assert.equal(buildVoiceScreen(surface, null, 'chart')?.isPreview, undefined);
  });

  it('keeps sensitive values and fallback text out of the structured snapshot', () => {
    const components = new Map<string, A2uiComponentNode>([
      ['root', { id: 'root', component: 'Column', children: ['Form-1'] }],
      [
        'Form-1',
        {
          id: 'Form-1',
          component: 'Form',
          fields: [
            { id: 'name', label: 'Name', kind: 'text' },
            { id: 'password', label: 'Password', kind: 'password' },
          ],
        },
      ],
    ]);
    const surface: ReducedSurface = {
      surfaceId: 'surface-1',
      catalogId: 'catalog-1',
      fallbackMarkdown: 'Name Anna, password secret',
      components,
    };

    const screen = buildVoiceScreen(
      surface,
      { surfaces: { 'surface-1': { form: { name: 'Anna', password: 'secret' } } } },
      'surface-1',
    );

    assert.ok(screen);
    assert.strictEqual(screen.fallbackMarkdown, undefined);
    assert.strictEqual(screen.isSensitive?.('name'), false);
    assert.strictEqual(screen.isSensitive?.('password'), true);
  });
});
