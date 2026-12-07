import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Agent, ToolRegistry, OpenAIClientToolSearchMiddleware } from '../agent/agent-library.ts';
import { scriptedModel } from '../../../vendor/agent-library/test-utils/scripted-model.ts';
import { MCPToolModel } from '../tools/impl/mcp-tool-model.ts';
import { presentRuntimeTools as presentation } from './tool-discovery-policy.ts';

describe('host bounded MCP exposure', () => {
  for (const route of ['openai', 'claude', 'portable'] as const) {
    const native = route !== 'portable';
    const claude = route === 'claude';
    it(`discovers and executes from 899 authorized operations using ${route} tools`, async () => {
      let effects = 0;
      const client = new Client({ name: 'fixture', version: '1' });
      client.callTool = async () => {
        effects++;
        return { content: [{ type: 'text', text: 'fixture result' }] };
      };
      const operations = Array.from(
        { length: 899 },
        (_, index) =>
          new MCPToolModel({
            mcpClient: client,
            serverLabel: 'github',
            tool: {
              name: `operation_${index}`,
              description: 'Read GitHub repository issues',
              inputSchema: {
                type: 'object',
                properties: { repository: { type: 'string' } },
                required: ['repository'],
                additionalProperties: false,
              },
            },
          }),
      );
      const registry = new ToolRegistry();
      for (const operation of operations) registry.registerTool(operation);
      const model = scriptedModel(
        [
          {
            toolCalls: [
              {
                toolName: native ? 'tool_search' : 'SearchIntegrationTools',
                toolCallId: 's',
                input: {
                  claude: { namespaces: ['connected_apps'], toolNames: ['operation_898'] },
                  openai: {
                    arguments: { namespaces: ['connected_apps'], toolNames: ['operation_898'] },
                    call_id: 's',
                  },
                  portable: { query: 'GitHub repository issues', toolNames: ['operation_898'] },
                }[route],
              },
            ],
          },
          {
            toolCalls: [
              {
                toolName: native ? 'operation_898' : 'CallIntegrationTool',
                input: native
                  ? { repository: 'owner/repo' }
                  : { toolName: 'operation_898', arguments: { repository: 'owner/repo' } },
              },
            ],
          },
          { text: 'Operation completed.' },
        ],
        {
          provider: {
            claude: 'bedrock.anthropic.messages',
            openai: 'bedrock-mantle.responses',
            portable: 'google.vertex.chat',
          }[route],
          modelId: {
            claude: 'global.anthropic.claude-sonnet-5',
            openai: 'openai.gpt-6-luna',
            portable: 'gemini-3.7-flash',
          }[route],
        },
      );
      const agent = new Agent({
        model,
        toolRegistry: registry,
        toolPresentation: presentation,
        modelSettings: { providerOptions: { openai: { store: false } } },
        modelMiddlewares: [new OpenAIClientToolSearchMiddleware()],
      });
      const handle = await agent.runHandle({
        query: 'Find and read the authorized repository operation.',
      });
      for await (const _part of handle.stream) {
        /* Real host, MCP wrapper and kernel; fake external effect only. */
      }
      const outcome = await handle.done;
      assert.equal(outcome.status, 'ok', JSON.stringify(outcome));
      assert.equal(effects, 1);
      assert.equal(model.calls.length, 3);
      assert.equal(
        model.calls[0].options.tools?.length,
        { claude: 900, openai: 1, portable: 2 }[route],
      );
      if (claude) {
        assert.ok(
          model.calls[0].options.tools
            ?.filter((tool) => tool.name !== 'tool_search')
            .every(
              (tool) =>
                tool.type === 'function' && tool.providerOptions?.anthropic?.deferLoading === true,
            ),
        );
        assert.equal(
          (JSON.stringify(model.calls[1].prompt).match(/tool-reference/g) ?? []).length,
          1,
        );
      } else assert.ok(!JSON.stringify(model.calls[0].options).includes('operation_898'));
      assert.ok(operations.every((operation) => operation.discovery === undefined));
    });
  }
  it('validates each operation independently when external schemas reuse an id', async () => {
    const effects: string[] = [];
    const client = new Client({ name: 'fixture', version: '1' });
    client.callTool = async ({ name }) => {
      effects.push(name);
      return { content: [{ type: 'text', text: 'fixture result' }] };
    };
    const operations = ['string', 'number'].map((type) => {
      const metadata = {
        name: `read_${type}`,
        description: 'Read an authorized repository value.',
        inputSchema: {
          $id: 'https://example.test/shared-input',
          type: 'object',
          properties: { value: { type } },
          required: ['value'],
          additionalProperties: false,
        },
      };
      return new MCPToolModel({ mcpClient: client, serverLabel: 'github', tool: metadata });
    });
    const registry = presentation({
      model: scriptedModel([], { provider: 'google.vertex.chat', modelId: 'gemini-3.7-flash' }),
      providerOptions: undefined,
      registry: new ToolRegistry(operations),
    });
    const call = registry.getToolByName('CallIntegrationTool');
    assert.ok(call?.execute);
    const context = { toolCallId: 'call', runner: { state: undefined } };
    await call.execute({ toolName: 'read_string', arguments: { value: 'issue' } }, context);
    await call.execute({ toolName: 'read_number', arguments: { value: 42 } }, context);
    assert.deepStrictEqual(effects, ['read_string', 'read_number']);
    const invalid = await call.execute(
      { toolName: 'read_number', arguments: { value: 'wrong type' } },
      context,
    );
    assert.match(String(invalid.output), /Not executed/);
    assert.deepStrictEqual(effects, ['read_string', 'read_number']);
  });
});
