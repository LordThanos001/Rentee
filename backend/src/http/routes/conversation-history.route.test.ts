import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createServer } from 'node:http';
import { SessionManager } from '../../../vendor/agent-library/sessions/session-manager.ts';
import { StateTree } from '../../../vendor/agent-library/state/state-tree.ts';
import { InMemoryStateBackend } from '../../../vendor/agent-library/state/in-memory-state-backend.ts';
import { createConversationHistoryRoute } from './conversation-history.route.ts';

it('returns the conversation without the agent notes stored beside it', async () => {
  const stored = [
    { role: 'user', content: 'Book a table for two.' },
    { role: 'assistant', content: [{ type: 'text', text: 'Partial' }] },
    {
      role: 'user',
      content: 'Generation stopped at a limit before completion.',
      providerOptions: {
        agentplace: { injected: true, authored: 'system', type: 'generation-limit' },
      },
    },
    { role: 'assistant', content: [{ type: 'text', text: 'Booked.' }] },
  ] as const;
  const sessions = new SessionManager(new StateTree(new InMemoryStateBackend()));
  for (const data of stored) {
    await sessions.appendMessage('session-1', {
      role: data.role,
      timestamp: '2026-10-31T00:00:00.000Z',
      data,
    });
  }
  const route = createConversationHistoryRoute(
    { getCurrentSessionKey: () => 'session-1' },
    { getSessionManager: () => sessions },
  );
  const server = createServer((req, res) => {
    void route.handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/conversation-history`);
    assert.deepStrictEqual(await response.json(), {
      sessionKey: 'session-1',
      conversationHistory: [stored[0], stored[1], stored[3]],
    });
  } finally {
    server.close();
  }
});
