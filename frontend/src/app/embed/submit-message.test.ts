import assert from 'node:assert/strict';
import { test } from 'node:test';
import { submitEmbeddedMessage } from './submit-message.ts';
import type { SendMessagePropsT } from '../lib/types/messages.ts';

test('text opens once and carries its original context across delayed activation', async () => {
  const startup = Promise.withResolvers<void>();
  let opens = 0;
  let context = { product: 'First' };
  const sent: SendMessagePropsT[] = [];
  const submission = submitEmbeddedMessage(
    { instruction: 'Explain it', metadata: { channel: 'omnibox' } },
    {
      websiteContext: context,
      engage: (intent) => {
        assert.equal(intent, 'text');
        return startup.promise;
      },
      onOpen: () => {
        opens++;
      },
      sendMessage: async (request) => {
        sent.push(request);
      },
    },
  );
  context = { product: 'Later' };
  assert.equal(opens, 1);
  assert.equal(sent.length, 0);
  startup.resolve();
  await submission;
  assert.deepStrictEqual(sent[0]?.metadata, {
    channel: 'omnibox',
    websiteContext: { product: 'First' },
  });
  assert.deepStrictEqual(context, { product: 'Later' });
});

test('recorded voice submits in the current presentation and preserves explicit context clearing', async () => {
  const sent: SendMessagePropsT[] = [];
  await submitEmbeddedMessage(
    { audio: 'recorded-audio' },
    {
      websiteContext: {},
      engage: async (intent) => {
        assert.equal(intent, 'voice');
      },
      onOpen: () => {
        assert.fail('A continuing voice turn must not reopen the overlay');
      },
      sendMessage: async (request) => {
        sent.push(request);
      },
    },
  );
  assert.deepStrictEqual(sent, [{ audio: 'recorded-audio', metadata: { websiteContext: {} } }]);
});
