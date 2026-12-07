import { it } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_SURFACE_CONTRACTS } from './index.ts';
import { contractToFlatToolSchema } from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { createSectionStackContract } from './section-stack.ts';
import { isRecord } from '../../util/type-guards.ts';

it('input schemas expose draft data without canvas-owned submission actions', () => {
  for (const name of ['Form', 'Summary', 'OptionGrid', 'List', 'ChoiceBoard']) {
    const contract = BUILTIN_SURFACE_CONTRACTS[name];
    assert.deepStrictEqual(contract.actions ?? {}, {}, name);
    const schema = contractToFlatToolSchema(contract);
    assert.ok(isRecord(schema.properties));
    assert.ok(!('submitLabel' in schema.properties), name);
    assert.ok(!('commitLabel' in schema.properties), name);
  }
  assert.ok(BUILTIN_SURFACE_CONTRACTS.Form.props.draftLabel);
  assert.ok(BUILTIN_SURFACE_CONTRACTS.OptionGrid.props.attachable);
  assert.ok(!BUILTIN_SURFACE_CONTRACTS.Summary.props.request.required);
});

it('a form plus a recap does not advertise a pending canvas action', () => {
  const stack = createSectionStackContract(BUILTIN_SURFACE_CONTRACTS);
  const props = {
    sections: [
      { component: 'Form', props: { fields: [{ id: 'email', label: 'Email', kind: 'email' }] } },
      {
        component: 'Summary',
        props: { lines: [{ key: 'time', label: 'Time', value: 'Afternoon' }] },
      },
    ],
  };
  assert.deepStrictEqual(stack.validateProps?.(props), []);
  assert.equal(stack.pendingAction?.(props), null);
});
