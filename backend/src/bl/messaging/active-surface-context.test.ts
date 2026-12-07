import assert from 'node:assert';
import { describe, it } from 'node:test';
import { formatActiveSurfacePayload } from './active-surface-context.ts';

describe('formatActiveSurfacePayload', () => {
  it('formats stable semantic context as data only', () => {
    const block = formatActiveSurfacePayload({
      surfaceId: 'treatment-1',
      renderContract: 'RenderTreatment',
      sections: [
        {
          component: 'TreatmentHero',
          props: { title: 'Wrinkle relaxers', image: 'treatment.jpg' },
        },
      ],
    });

    assert.strictEqual(
      block,
      '<active_surface>\n{"renderContract":"RenderTreatment","sections":[{"component":"TreatmentHero","props":{"image":"treatment.jpg","title":"Wrinkle relaxers"}}],"surfaceId":"treatment-1"}\n</active_surface>',
    );
  });

  it('returns no block without an accepted target', () => {
    assert.strictEqual(formatActiveSurfacePayload(null), '');
  });

  it('bounds large values while keeping valid JSON', () => {
    const block = formatActiveSurfacePayload({
      surfaceId: 'surface-1',
      renderContract: 'RenderAnalysis',
      sections: Array.from({ length: 100 }, (_, index) => ({
        component: `Section${index}`,
        props: { copy: 'x'.repeat(5_000), values: Array.from({ length: 100 }, () => 'value') },
      })),
    });

    assert.ok(block.length <= 12_000);
    const json = block.split('\n').at(-2);
    assert.ok(json);
    assert.doesNotThrow(() => JSON.parse(json));
    assert.match(json, /omitted/);
  });

  it('bounds adversarial property names as well as values', () => {
    const longKey = 'k'.repeat(10_000);
    const block = formatActiveSurfacePayload({
      surfaceId: 'surface-1',
      renderContract: 'RenderAnalysis',
      sections: Array.from({ length: 20 }, (_, index) => ({
        component: `Section${index}`,
        props: Object.fromEntries(
          Array.from({ length: 20 }, (__, keyIndex) => [`${longKey}-${keyIndex}`, 'visible value']),
        ),
      })),
    });

    assert.ok(block.length <= 12_000);
    const json = block.split('\n').at(-2);
    assert.ok(json);
    assert.doesNotThrow(() => JSON.parse(json));
  });
});
