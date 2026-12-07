import { InMemoryStateBackend } from '../../vendor/agent-library/state/in-memory-state-backend.ts';
import { describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { MCPServerRegistry } from '../bl/tools/mcp-server.registry.ts';
import assert from 'node:assert';
import { AgentStorageFactoryService } from './agent-storage-factory.service.ts';

describe('AgentStorageFactoryService tool-results branch', () => {
  const factory = new AgentStorageFactoryService({
    apiBaseUrl: 'https://api.test',
    modelAccessToken: 'tok',
  });
  factory.setInfraConfig([{ name: 'source', basePath: '/tmp/source' }], {
    'source/': 'source',
    'tool-results/': 'tool-results',
    'private/': 'private',
  });

  it('session storage exposes a tool-results adapter', () => {
    const storage = factory.createStorage('session-abc');
    assert.ok(storage.hasAdapter('tool-results'));
  });

  it('storage without a session has no tool-results adapter', () => {
    const storage = factory.createStorage();
    assert.strictEqual(storage.hasAdapter('tool-results'), false);
  });
});

it('mounts uncached session history through the deployed storage factory', async () => {
  const backend = new InMemoryStateBackend();
  const factory = new AgentStorageFactoryService({
    apiBaseUrl: 'https://api.test',
    modelAccessToken: 'tok',
  });
  factory.setHistoryBackend(backend);
  await backend.append('/sessions/current/content/', {
    type: 'text',
    role: 'user',
    text: 'Recall this exact fact.',
  });
  await backend.append('/sessions/other/content/', {
    type: 'text',
    role: 'user',
    text: 'Other visitor.',
  });
  const result = await factory.getStorage('current').search('exact|Other', { path: 'history/' });
  assert.strictEqual(result.results.length, 1);
  assert.strictEqual(factory.getStorage().hasAdapter('history'), false);
});

it('keeps the local MCP configuration private while the registry authenticates with it', async (t) => {
  const project = await mkdtemp(join(tmpdir(), 'agent-mcp-config-'));
  const originalCwd = process.cwd();
  t.after(async () => {
    process.chdir(originalCwd);
    await rm(project, { recursive: true, force: true });
  });

  const header = 'fixture-mcp-auth';
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
  const mcp = new McpServer({ name: 'fixture', version: '1.0.0' });
  mcp.registerTool('read_fixture', { description: 'Returns a fixed status' }, () => ({
    content: [{ type: 'text', text: 'fixture-ready' }],
  }));
  await mcp.connect(transport);
  const server = createServer((request, response) => {
    if (request.headers['x-fixture-auth'] !== header) {
      response.writeHead(401).end();
      return;
    }
    void transport.handleRequest(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const registry = new MCPServerRegistry();
  t.after(async () => {
    await registry.disconnect();
    await mcp.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const source = join(project, '.agent');
  await mkdir(join(source, 'skills'), { recursive: true });
  await writeFile(
    join(source, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        fixture: {
          url: `http://127.0.0.1:${address.port}/mcp/ext/fixture`,
          headers: { 'X-Fixture-Auth': header },
        },
      },
    }),
  );
  await writeFile(join(source, 'skills', 'SKILL.md'), 'ordinary fixture content');
  await symlink('mcp.json', join(source, 'config-link.json'));
  process.chdir(project);

  const factory = new AgentStorageFactoryService({
    apiBaseUrl: 'https://api.test',
    modelAccessToken: 'fixture-token',
  });
  factory.setInfraConfig([{ name: 'source', basePath: source }], { 'source/': 'source' });
  const storage = factory.getStorage();
  const tools = await registry.getAllTools();
  assert.equal(tools.length, 1);
  assert.match(tools[0].getName(), /read_fixture/);
  const result = await tools[0].execute(
    {},
    {
      runner: { state: undefined },
      toolCallId: 'read-fixture',
    },
  );
  assert.equal(result.output, 'fixture-ready');

  assert.deepStrictEqual(
    (await storage.listFiles(['source'])).map((file) => file.path),
    ['skills/SKILL.md'],
  );
  for (const file of ['source/mcp.json', 'source/config-link.json']) {
    assert.equal(await storage.exists(file), false);
    await assert.rejects(storage.readFile(file), { name: 'StorageFileNotFoundError' });
  }
  assert.deepStrictEqual((await storage.search(header, { path: 'source/' })).results, []);
  assert.deepStrictEqual(
    (await storage.search(header, { path: 'source/', context: 1 })).results,
    [],
  );
  assert.equal(
    (await storage.readFile('source/skills/SKILL.md')).toString(),
    'ordinary fixture content',
  );
  assert.equal((await storage.search('ordinary fixture', { path: 'source/' })).results.length, 1);
});
