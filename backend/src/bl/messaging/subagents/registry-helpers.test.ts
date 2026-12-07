import { describe, test } from 'node:test';
import { strict as assert } from 'node:assert';
import { z } from 'zod';
import {
  AgentFactory,
  DefaultPresenter,
  ToolLoopAgentRunner,
  ToolModel,
  ToolRegistry,
  defaultPolicies,
} from '../../agent/agent-library.ts';
import { scriptedModel } from '../../../../vendor/agent-library/test-utils/scripted-model.ts';
import { applyToolDiscovery } from '../tool-discovery-policy.ts';
import { inheritToolsFromParent } from './registry-helpers.ts';

function makeTool(name: string, audience?: 'model' | 'visitor'): ToolModel {
  return new ToolModel({
    toolType: 'function',
    name,
    description: `${name} test tool`,
    parametersSchema: z.object({}),
    ...(audience ? { audience } : {}),
  });
}

describe('inheritToolsFromParent', () => {
  test('excludes visitor-audience tools and the Subagent tool; keeps model-audience tools', () => {
    const parent = new ToolRegistry([
      makeTool('RenderTable', 'visitor'),
      makeTool('manageRecords'),
      makeTool('Subagent'),
      makeTool('grep'),
    ]);

    const child = inheritToolsFromParent(parent);
    const names = child.getAllTools().map((tool) => tool.getName());

    assert.deepEqual(names.sort(), ['grep', 'manageRecords']);
  });

  test('a whitelist cannot reintroduce a visitor-audience tool', () => {
    const parent = new ToolRegistry([makeTool('RenderTable', 'visitor'), makeTool('grep')]);

    const child = inheritToolsFromParent(parent, {
      includeOnlyNames: ['RenderTable', 'grep'],
    });
    const names = child.getAllTools().map((tool) => tool.getName());

    assert.deepEqual(names, ['grep']);
  });

  test('parent discovery does not mutate an existing child registry', async () => {
    const parent = new ToolRegistry([makeTool('getCurrentTime'), makeTool('web_search')]);
    const child = inheritToolsFromParent(parent);
    const presented = applyToolDiscovery(parent, 'openai-client-search');
    const model = scriptedModel([{ text: 'Done.' }], { provider: 'bedrock-mantle.responses' });
    const agent = new AgentFactory({
      runner: new ToolLoopAgentRunner(),
      presenter: new DefaultPresenter(),
      policies: defaultPolicies,
    }).create({ model, toolRegistry: child });
    await (await agent.runHandle({ query: 'Search for the hours.' })).done;

    assert.equal(presented.getToolByName('web_search')?.discovery?.group.name, 'research');
    assert.equal(parent.getToolByName('web_search')?.discovery, undefined);
    assert.deepStrictEqual(
      (model.calls[0]?.options.tools ?? []).map((tool) => [
        tool.name,
        tool.type === 'function' ? tool.providerOptions : tool.id,
      ]),
      [
        ['getCurrentTime', undefined],
        ['web_search', undefined],
      ],
    );
  });
});
