import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PersistToMemoryBankTool, VISITOR_CONTEXT_TOOL } from './memory-bank.tool.ts';
import type { VisitorContextUpdate } from '../../../../../shared/visitor-context.ts';
import Agent from '../../../../vendor/agent-library/core/agent.ts';
import { scriptedModel } from '../../../../vendor/agent-library/test-utils/scripted-model.ts';
import { ToolRegistry } from '../tool.registry.ts';
import { formatVisitorNotesPayload, visitorNotesDirective } from '../../messaging/prompts.ts';

test('memory tool emits the shared update shape for all supported operations', async () => {
  const tool = new PersistToMemoryBankTool([
    { id: 'note-1', summary: 'Prefers quiet places', timestamp: 1 },
  ]);
  const operations: VisitorContextUpdate[] = [
    { operation: 'upsert', summary: 'Prefers quiet places' },
    { operation: 'upsert', id: 'note-1', summary: 'This trip requires quiet accommodation' },
    { operation: 'remove', id: 'note-1' },
    { operation: 'clear' },
  ];
  for (const update of operations) {
    const result = await tool.execute(update);
    assert.deepEqual(result.uiProps, update);
  }
  assert.deepEqual((await tool.execute({ summary: 'Call me Eugene' })).uiProps, {
    operation: 'upsert',
    summary: 'Call me Eugene',
  });
});

test('invalid updates cannot request a browser write', async () => {
  const tool = new PersistToMemoryBankTool([]);
  const schema = tool.parametersSchema;
  assert.ok('safeParse' in schema && typeof schema.safeParse === 'function');
  for (const update of [
    { operation: 'remove' },
    { operation: 'upsert', summary: ' ' },
    { summary: 'x'.repeat(501) },
  ]) {
    assert.equal(schema.safeParse(update).success, false);
  }
  assert.equal((await tool.execute({ operation: 'remove' })).uiProps, undefined);
});

test('mistyped and well-formed unknown IDs fail instead of requesting a browser write', async () => {
  const id = '85e7ee91-854b-4f73-bcca-95ca9911c4a3';
  const tool = new PersistToMemoryBankTool([
    { id, summary: 'Prefers quiet seaside places and trains', timestamp: 1 },
  ]);
  for (const unknownId of [
    '85e7ee91-854b-4f73-bcc-95ca9911c4a3',
    '85e7ee91-854b-4f73-bccb-95ca9911c4a3',
  ]) {
    for (const operation of ['upsert', 'remove'] as const) {
      await assert.rejects(
        tool.execute({ operation, id: unknownId, summary: 'Prefers quiet mountains and trains' }),
        /Unknown visitor note ID.*No browser write was requested.*exact ID.*retry/,
      );
    }
  }
  const corrected = {
    operation: 'upsert',
    id,
    summary: 'Prefers quiet mountains and trains',
  } as const;
  assert.deepEqual((await tool.execute(corrected)).uiProps, corrected);
});

test('a fresh empty bank does not accept an ID from an earlier conversation', async () => {
  const tool = new PersistToMemoryBankTool([]);
  await assert.rejects(
    tool.execute({ id: 'old-note', summary: 'Changed preference' }),
    /Unknown visitor note ID/,
  );
  assert.deepEqual((await tool.execute({ summary: 'A new preference' })).uiProps, {
    operation: 'upsert',
    summary: 'A new preference',
  });
});

test('the model loop receives the rejection and only the corrected call emits a memory update', async () => {
  const bank = [{ id: 'preference-1', summary: 'Prefers seaside places and trains', timestamp: 1 }];
  const correction = {
    operation: 'upsert',
    id: 'preference-1',
    summary: 'Prefers mountain villages and trains',
  };
  const model = scriptedModel([
    {
      toolCalls: [{ toolName: VISITOR_CONTEXT_TOOL, input: { ...correction, id: 'preference-l' } }],
    },
    { toolCalls: [{ toolName: VISITOR_CONTEXT_TOOL, input: correction }] },
    { text: 'A quiet mountain village would suit you.' },
  ]);
  const registry = new ToolRegistry();
  registry.registerTool(new PersistToMemoryBankTool(bank));
  const agent = new Agent({
    model,
    toolRegistry: registry,
    systemInstruction: [
      visitorNotesDirective(VISITOR_CONTEXT_TOOL),
      formatVisitorNotesPayload(bank, 2),
    ].join('\n'),
  });
  const handle = await agent.runHandle({ query: 'I now prefer mountains. I still prefer trains.' });
  const updates: unknown[] = [];
  let rejected = false;
  for await (const content of handle.stream) {
    if (content.type !== 'Tool' || content.tool.name !== VISITOR_CONTEXT_TOOL) {
      continue;
    }
    if (content.streaming?.state === 'output-error') {
      rejected = true;
    }
    if (content.content !== undefined) {
      updates.push(content.content);
    }
  }
  assert.equal((await handle.done).status, 'ok');
  assert.equal(rejected, true);
  assert.equal(model.calls.length, 3);
  assert.match(JSON.stringify(model.calls[1].prompt), /Unknown visitor note ID.*exact ID/);
  assert.deepEqual(updates, [correction]);
});
