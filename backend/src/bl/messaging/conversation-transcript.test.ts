import assert from 'node:assert/strict';
import { it } from 'node:test';
import { conversationTranscript } from './conversation-transcript.ts';

it('keeps what visitors wrote and the agent answered, and leaves out the agent notes', () => {
  const visitor = { role: 'user', content: 'Book a table for two.' };
  const steered = {
    role: 'user',
    content: 'Make it at eight.',
    providerOptions: { agentplace: { injected: true, authored: 'user' } },
  };
  const answer = { role: 'assistant', content: [{ type: 'text', text: 'Booking' }] };
  const note = {
    role: 'user',
    content: 'Generation stopped at a limit before completion.',
    providerOptions: {
      agentplace: { injected: true, authored: 'system', type: 'generation-limit' },
    },
  };
  const summary = {
    role: 'user',
    content: 'Earlier turns.',
    providerOptions: { agentplace: { injected: true, type: 'compaction-summary' } },
  };
  assert.deepStrictEqual(conversationTranscript([summary, visitor, answer, note, steered]), [
    visitor,
    answer,
    steered,
  ]);
});
