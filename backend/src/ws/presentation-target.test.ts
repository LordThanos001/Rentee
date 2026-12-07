import assert from 'node:assert';
import { describe, it } from 'node:test';
import { parsePresentationTarget, resolvePresentationTarget } from './presentation-target.ts';

describe('parsePresentationTarget', () => {
  it('accepts only one bounded surface id', () => {
    assert.deepStrictEqual(parsePresentationTarget({ surfaceId: 'surface-1' }), {
      status: 'accepted',
      surfaceId: 'surface-1',
    });
    assert.deepStrictEqual(parsePresentationTarget(undefined), { status: 'absent' });
  });

  it('rejects browser-authored structure and oversized ids', () => {
    assert.deepStrictEqual(
      parsePresentationTarget({ surfaceId: 'surface-1', props: { title: 'injected' } }),
      { status: 'rejected', reason: 'invalid-shape' },
    );
    assert.deepStrictEqual(parsePresentationTarget({ surfaceId: 'x'.repeat(257) }), {
      status: 'rejected',
      reason: 'oversized',
    });
    assert.deepStrictEqual(parsePresentationTarget({ surfaceId: '' }), {
      status: 'rejected',
      reason: 'invalid-shape',
    });
  });
});

describe('resolvePresentationTarget', () => {
  it('validates and forwards the exact historical content identity without accepting browser props', () => {
    assert.deepStrictEqual(
      parsePresentationTarget({ surfaceId: 'surface', contentId: 'content' }),
      {
        status: 'accepted',
        surfaceId: 'surface',
        contentId: 'content',
      },
    );
    for (const contentId of ['', 42, null, {}, 'x'.repeat(257)]) {
      assert.strictEqual(
        parsePresentationTarget({ surfaceId: 'surface', contentId }).status,
        'rejected',
      );
    }
    assert.strictEqual(
      parsePresentationTarget({
        surfaceId: 'surface',
        contentId: 'content',
        nodes: [],
      }).status,
      'rejected',
    );
  });
  const context = {
    surfaceId: 'surface-1',
    renderContract: 'Treatment',
    sections: [{ component: 'Treatment', props: { title: 'Wrinkle relaxers' } }],
  };

  it('resolves a known id to the server-owned snapshot', () => {
    assert.deepStrictEqual(
      resolvePresentationTarget({ surfaceId: 'surface-1' }, (surfaceId) =>
        surfaceId === 'surface-1' ? context : null,
      ),
      { status: 'accepted', surfaceId: 'surface-1', activeSurface: context },
    );
  });

  it('normalizes unknown, malformed, oversized, and absent targets without guessing', () => {
    const resolver = () => null;
    assert.deepStrictEqual(resolvePresentationTarget({ surfaceId: 'missing' }, resolver), {
      status: 'rejected',
      reason: 'unknown-or-empty',
      surfaceId: 'missing',
      activeSurface: null,
    });
    assert.deepStrictEqual(resolvePresentationTarget({ surfaceId: 42 }, resolver), {
      status: 'rejected',
      reason: 'invalid-shape',
      activeSurface: null,
    });
    assert.deepStrictEqual(resolvePresentationTarget({ surfaceId: 'x'.repeat(257) }, resolver), {
      status: 'rejected',
      reason: 'oversized',
      activeSurface: null,
    });
    assert.deepStrictEqual(resolvePresentationTarget(undefined, resolver), {
      status: 'absent',
      activeSurface: null,
    });
  });
});
