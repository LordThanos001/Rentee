import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveSurface, type ResolvedNode } from '../../../../vendor/agentplace-a2ui/walker.ts';
import { A2uiSurfaceStore } from '../state/A2uiSurfaceStore.ts';
import { surfaceNodeForDisplay } from './display-node.ts';

const citation = '\uE200cite\uE202turn1view0\uE202turn1view3\uE201';

function node(props: Record<string, unknown>): ResolvedNode {
  return {
    id: 'root',
    component: 'CustomAnswer',
    props,
    known: false,
    children: [],
    danglingChildIds: [],
    bindings: {},
  };
}

describe('surface citation display projection', () => {
  it('cleans custom highlights, nested card content and plain table cells without mutating props', () => {
    const input = node({
      highlight: `Answer${citation}`,
      cards: [{ message: `Details${citation}` }],
      rows: [[`Fact${citation}`, '[Source](https://example.com)']],
    });
    const displayed = surfaceNodeForDisplay(input);
    assert.deepStrictEqual(displayed.props, {
      highlight: 'Answer',
      cards: [{ message: 'Details' }],
      rows: [['Fact', '[Source](https://example.com)']],
    });
    assert.equal(input.props.highlight, `Answer${citation}`);
    assert.strictEqual(displayed.children, input.children);
    assert.strictEqual(displayed.bindings, input.bindings);
  });

  it('retains identities, action payloads, validation, addresses and code exactly', () => {
    const opaque = {
      action: { context: { note: citation } },
      checks: [{ message: citation }],
      context: { content: citation },
      id: citation,
      itemId: citation,
      itemIds: [citation],
      url: `https://example.com/${citation}`,
      imageUrl: citation,
      href: citation,
      src: citation,
      path: citation,
      code: `console.log('${citation}')`,
    };
    const input = node({ ...opaque, message: `Answer${citation}` });
    input.id = citation;
    const displayed = surfaceNodeForDisplay(input);
    assert.equal(displayed.id, citation);
    for (const [key, value] of Object.entries(opaque)) {
      assert.strictEqual(displayed.props[key], value);
    }
    assert.equal(displayed.props.message, 'Answer');
  });

  it('preserves controlled values while cleaning a bound display label', () => {
    const input = node({ value: citation, values: [citation], text: `Label${citation}` });
    input.bindings = { value: '/draft', values: '/choices', text: '/label' };
    assert.deepStrictEqual(surfaceNodeForDisplay(input).props, {
      value: citation,
      values: [citation],
      text: 'Label',
    });
  });

  it('does not allocate a new node for already-clean content', () => {
    const input = node({ message: 'Answer', rows: [['a', 'b']], details: { value: 'Known fact' } });
    assert.strictEqual(surfaceNodeForDisplay(input), input);
  });

  it('cleans streamed and replayed wire nodes while the stored graph keeps its original content', () => {
    const store = new A2uiSurfaceStore();
    store.applySurfaceEvent('agentplace.a2ui.createSurface', {
      surfaceId: 'answer',
      catalogId: 'custom',
      previewToolCallId: 'render-1',
    });
    const contents = [`Growing${citation.slice(0, 3)}`, `Complete${citation}`];
    for (const message of contents) {
      const update = {
        surfaceId: 'answer',
        previewToolCallId: 'render-1',
        components: [{ id: 'root', component: 'CustomAnswer', message }],
      };
      store.applySurfaceEvent('agentplace.a2ui.updateComponents', update);
      const surface = store.surfaces.get('answer');
      assert.ok(surface);
      const tree = resolveSurface(surface, {});
      assert.ok(tree);
      assert.equal(
        surfaceNodeForDisplay(tree).props.message,
        message.startsWith('Growing') ? 'Growing' : 'Complete',
      );
      assert.equal(surface.components.get('root')?.message, message);
    }
    const replay = new A2uiSurfaceStore();
    replay.applySurfaceEvent('agentplace.a2ui.createSurface', {
      surfaceId: 'saved',
      catalogId: 'custom',
    });
    replay.applySurfaceEvent('agentplace.a2ui.updateComponents', {
      surfaceId: 'saved',
      components: [{ id: 'root', component: 'Table', rows: [[`Saved${citation}`]] }],
    });
    const saved = replay.surfaces.get('saved');
    assert.ok(saved);
    const tree = resolveSurface(saved, {});
    assert.ok(tree);
    assert.deepStrictEqual(surfaceNodeForDisplay(tree).props.rows, [['Saved']]);
  });
});
