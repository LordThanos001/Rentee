import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateComponentProps } from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { CHART } from './chart.ts';
import { FORM } from './form.ts';

const KINDS = ['text', 'email', 'phone', 'choice', 'note'];

function formWithKind(kind: string): Record<string, unknown> {
  return {
    fields: [
      { id: 'name', label: 'Name', kind: 'text' },
      {
        id: 'when',
        label: 'When',
        kind,
        ...(kind === 'choice' ? { options: [{ value: 'a', label: 'A' }] } : {}),
      },
    ],
  };
}

describe('contract enum validation', () => {
  it('rejects an item field outside its enum and names the path and allowed values', () => {
    assert.deepStrictEqual(validateComponentProps(FORM, formWithKind('date')), [
      'Prop "fields[1].kind" of Form is "date"; allowed values: text, email, phone, choice, note.',
    ]);
  });

  it('accepts every declared item kind', () => {
    for (const kind of KINDS) {
      assert.deepStrictEqual(validateComponentProps(FORM, formWithKind(kind)), [], kind);
    }
  });

  it('rejects a top-level string prop outside its enum', () => {
    const problems = validateComponentProps(CHART, {
      chartType: 'donut',
      categories: ['a'],
      series: [{ label: 'x', values: [1] }],
    });
    assert.deepStrictEqual(problems, [
      'Prop "chartType" of Chart is "donut"; allowed values: bar, line, area, pie.',
    ]);
  });
});
