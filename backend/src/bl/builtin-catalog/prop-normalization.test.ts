import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ComponentContract } from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { normalizeContractProps } from './prop-normalization.ts';

const FIXTURE: ComponentContract = {
  component: 'Fixture',
  purpose: 'Fixture.',
  props: {
    items: { type: 'array', items: { type: 'string', description: 'Item' }, description: 'Items' },
    columns: { type: 'string', enum: ['1', '2'], description: 'Columns' },
    label: { type: 'string', description: 'Label' },
  },
};

describe('normalizeContractProps', () => {
  it('parses an array prop sent as a JSON string of a non-empty array', () => {
    assert.deepStrictEqual(normalizeContractProps(FIXTURE, { items: ' ["a","b"] ' }), {
      items: ['a', 'b'],
    });
  });

  it('leaves strings that are not a non-empty JSON array for validation to reject', () => {
    for (const items of ['', 'a', '[]', '{"a":1}', '["a"', '"[1]"']) {
      assert.deepStrictEqual(normalizeContractProps(FIXTURE, { items }), { items });
    }
  });

  it('closes an element object the model left open before the next element', () => {
    const sent =
      '[{"component":"Table","props":{"caption":"Open Tue–Sun, {12:00}–23:00.", "rows":[["Chef\'s Table","€55"]]},' +
      ' {"component":"Form","props":{"fields":[{"id":"name","kind":"text"}]}}]';
    assert.deepStrictEqual(normalizeContractProps(FIXTURE, { items: sent }), {
      items: [
        {
          component: 'Table',
          props: { caption: 'Open Tue–Sun, {12:00}–23:00.', rows: [["Chef's Table", '€55']] },
        },
        { component: 'Form', props: { fields: [{ id: 'name', kind: 'text' }] } },
      ],
    });
  });

  it('keeps refusing a truncated or otherwise broken element list', () => {
    for (const items of [
      '[{"component":"Table","props":{"rows":[]},{"component":"Form","props":{"fields":[',
      '[{"component":"Table","props":{"rows":[]}},{"component":"Form","props":{{"id":"x"}}}]',
      '[{"a":1},,{"a":2}]',
      '[{"component":"Table","props":{"rows":[],{"id":"x"}}}]',
    ]) {
      assert.deepStrictEqual(normalizeContractProps(FIXTURE, { items }), { items });
    }
  });

  it('writes a scalar whose text is an enum value as that string', () => {
    assert.deepStrictEqual(normalizeContractProps(FIXTURE, { columns: 2 }), { columns: '2' });
    assert.deepStrictEqual(normalizeContractProps(FIXTURE, { columns: 3 }), { columns: 3 });
    assert.deepStrictEqual(normalizeContractProps(FIXTURE, { label: 2 }), { label: 2 });
  });

  it('passes undeclared keys through and adds no absent props', () => {
    assert.deepStrictEqual(normalizeContractProps(FIXTURE, { extra: '[1]' }), { extra: '[1]' });
  });
});
