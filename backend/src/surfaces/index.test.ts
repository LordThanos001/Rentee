import { describe, it } from 'node:test';
import assert from 'node:assert';
import { AGENT_SURFACE_CONTRACTS } from './index.ts';
import { contractToFlatToolSchema } from '../../vendor/agentplace-a2ui/contract-schema.ts';
import { assertProviderSafeToolSchema } from '../bl/tools/impl/schema-dialect-guards.ts';

describe('agent surface contracts', () => {
  for (const [name, contract] of Object.entries(AGENT_SURFACE_CONTRACTS)) {
    it(`${name} is provider-safe and carries a purpose`, () => {
      assert.ok(contract.purpose.length > 0, `${name} needs a purpose`);
      assertProviderSafeToolSchema(contractToFlatToolSchema(contract), `Render${name}`);
    });
  }
});
