/**
 * Guard for the generic surface-tool factory: runs against FIXTURE contracts —
 * platform tests must not depend on agent-zone content. The agent's real
 * contracts are held to the same dialect rules by `src/surfaces/index.test.ts`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { SurfaceTool, createRenderSurfaceTool } from './render-surface.tool.ts';
import { assembleSurfaceContracts } from '../../builtin-catalog/assemble-surface-contracts.ts';
import { assertProviderSafeToolSchema } from './schema-dialect-guards.ts';
import { isRecord } from '../../../util/type-guards.ts';
import type { ComponentContract } from '../../../../vendor/agentplace-a2ui/contract-schema.ts';

/** Fixture contracts exercising every PropSpec feature: enum, nested
 *  array-of-object items, object props, required flags. */
const FIXTURE_CONTRACTS: Record<string, ComponentContract> = {
  Alpha: {
    component: 'Alpha',
    purpose: 'Fixture screen with an item list.',
    props: {
      heading: { type: 'string', required: true, description: 'Heading' },
      entries: {
        type: 'array',
        required: true,
        items: {
          id: { type: 'string', required: true, description: 'Entry id' },
          tags: {
            type: 'array',
            items: { name: { type: 'string', required: true, description: 'Tag name' } },
            description: 'Nested list',
          },
        },
        description: 'The entries',
      },
    },
    publishes: { '/alpha/pick': { valueType: 'string' } },
    actions: { pick: { context: { id: { type: 'string', description: 'picked id' } } } },
  },
  Beta: {
    component: 'Beta',
    purpose: 'Fixture screen with an enum and a binding.',
    props: {
      mode: { type: 'string', enum: ['one', 'two'], description: 'Mode' },
      value: { type: 'object', description: 'Binding: {path}' },
    },
    publishes: {},
    actions: {},
  },
};

describe('surface tool factory (platform guard, fixture contracts)', () => {
  const sets = assembleSurfaceContracts(FIXTURE_CONTRACTS, {});
  const renderSurface = createRenderSurfaceTool({
    agentContracts: sets.agentContracts,
    builtinContracts: sets.builtinContracts,
    catalogId: 'fixture:catalog-v1',
    mode: 'full',
    stateTree: null,
    sessionKey: 'test-session',
  });
  const perContract = Object.values(FIXTURE_CONTRACTS).map(
    (contract) => new SurfaceTool({ contract, catalogId: 'fixture:catalog-v1' }),
  );

  it('produces one RenderSurface tool whose sections span every contract', () => {
    assert.equal(renderSurface.name, 'RenderSurface');
    const schema = renderSurface.parametersSchema;
    assert.ok(isRecord(schema) && isRecord(schema['jsonSchema']));
    const sections = isRecord(schema['jsonSchema']['properties'])
      ? schema['jsonSchema']['properties']['sections']
      : undefined;
    const items = isRecord(sections) ? sections['items'] : undefined;
    const properties = isRecord(items) ? items['properties'] : undefined;
    const component = isRecord(properties) ? properties['component'] : undefined;
    assert.deepStrictEqual(isRecord(component) ? component['enum'] : undefined, ['Alpha', 'Beta']);
  });

  it('threads each contract purpose into the tool description', () => {
    assert.ok(renderSurface.description?.includes('Fixture screen with an item list.'));
    assert.ok(renderSurface.description?.includes('Fixture screen with an enum and a binding.'));
  });

  it('every generated schema passes both provider dialects (Bedrock + Gemini proto)', () => {
    for (const tool of [renderSurface, ...perContract]) {
      const parametersSchema = tool.parametersSchema;
      if (!isRecord(parametersSchema) || !isRecord(parametersSchema['jsonSchema'])) {
        throw new Error(`${tool.name}: parametersSchema is not a jsonSchema() wrapper`);
      }
      assertProviderSafeToolSchema(parametersSchema['jsonSchema'], tool.name);
    }
  });
});
