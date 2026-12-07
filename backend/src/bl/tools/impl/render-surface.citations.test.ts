import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSurfaceEvents } from './render-surface.helpers.ts';
import type { ComponentContract } from '../../../../vendor/agentplace-a2ui/contract-schema.ts';

const citation = '\uE200cite\uE202turn1view0\uE202turn1view3\uE201';
const contract: ComponentContract = {
  component: 'Answer',
  purpose: 'Explain an answer',
  props: { message: { type: 'string', required: true, description: 'Explanation' } },
  fallbackTemplate: (props) => String(props.message),
};

describe('citation-free surface text projection', () => {
  it('cleans a channel fallback while retaining source links and the original component graph', () => {
    const message = `Answer.${citation} [Source](https://example.com)`;
    const result = buildSurfaceEvents({
      surfaceId: 's',
      catalogId: 'c',
      contract,
      props: { message },
    });
    assert.equal(result.ok, true);
    if (!result.ok) {
      return;
    }
    assert.equal(result.fallbackMarkdown, 'Answer. [Source](https://example.com)');
    assert.deepStrictEqual(result.events[1].value, {
      surfaceId: 's',
      components: [{ id: 'root', component: 'Answer', message }],
    });
  });

  it('also cleans the derived fallback of a contract without its own text projection', () => {
    const { fallbackTemplate: _, ...withoutFallback } = contract;
    const result = buildSurfaceEvents({
      surfaceId: 's',
      catalogId: 'c',
      contract: withoutFallback,
      props: { message: `Answer.${citation}` },
    });
    assert.equal(result.ok, true);
    if (!result.ok) {
      return;
    }
    assert.equal(result.fallbackMarkdown, '# Answer\nAnswer.');
  });
});
