import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createBedrockAnthropic } from '@ai-sdk/amazon-bedrock/anthropic';
import type { LanguageModelV3, LanguageModelV3Prompt } from '@ai-sdk/provider';
import { isRecord } from '../../util/type-guards.ts';

const prompt: LanguageModelV3Prompt = [
  { role: 'user', content: [{ type: 'text', text: 'Show the answer' }] },
  {
    role: 'assistant',
    content: [
      {
        type: 'reasoning',
        text: 'Present the verified answer.',
        providerOptions: {
          anthropic: { signature: 'test-signature' },
          bedrock: { signature: 'test-signature' },
          openai: { itemId: 'rs_test', reasoningEncryptedContent: 'test-encrypted' },
        },
      },
      {
        type: 'tool-call',
        toolCallId: 'call_final',
        toolName: 'RenderAnswer',
        input: { surfaceId: 'screen', title: 'Answer', finishTurn: true },
      },
    ],
  },
  {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: 'call_final',
        toolName: 'RenderAnswer',
        output: { type: 'text', value: 'Rendered on screen.' },
      },
    ],
  },
  { role: 'user', content: [{ type: 'text', text: 'Explain that answer' }] },
];

describe('provider serialization after a tool-only answer', () => {
  for (const provider of ['openai', 'anthropic', 'bedrock'] as const) {
    it(`${provider} serializes the pair and next request without an assistant acknowledgement`, async () => {
      let request: unknown;
      const fetch: typeof globalThis.fetch = async (_url, init) => {
        assert.equal(typeof init?.body, 'string');
        assert.ok(typeof init?.body === 'string');
        request = JSON.parse(init.body);
        throw new Error('fixture: request captured, no network');
      };
      let model: LanguageModelV3;
      if (provider === 'openai') {
        model = createOpenAI({ apiKey: 'fixture', fetch }).responses('gpt-5');
      } else if (provider === 'anthropic') {
        model = createAnthropic({ apiKey: 'fixture', fetch })('claude-sonnet-4-5');
      } else {
        model = createBedrockAnthropic({ apiKey: 'fixture', region: 'us-east-1', fetch })(
          'global.anthropic.claude-sonnet-5',
        );
      }
      await assert.rejects(
        async () =>
          model.doGenerate({
            prompt,
            providerOptions: { openai: { store: false } },
            tools: [
              {
                type: 'function',
                name: 'RenderAnswer',
                inputSchema: {
                  type: 'object',
                  properties: {
                    surfaceId: { type: 'string' },
                    title: { type: 'string' },
                    finishTurn: { type: 'boolean' },
                  },
                  required: ['surfaceId', 'title'],
                },
              },
            ],
          }),
        /fixture: request captured/,
      );
      assert.ok(isRecord(request));
      if (provider === 'openai') {
        assert.ok(Array.isArray(request.input));
        const input = request.input;
        const callIndex = input.findIndex(
          (part) => isRecord(part) && part.type === 'function_call',
        );
        assert.ok(callIndex >= 0);
        assert.ok(isRecord(input[callIndex]) && input[callIndex].call_id === 'call_final');
        assert.ok(
          isRecord(input[callIndex + 1]) && input[callIndex + 1].type === 'function_call_output',
        );
        assert.ok(isRecord(input[callIndex + 1]) && input[callIndex + 1].call_id === 'call_final');
        assert.ok(isRecord(input[callIndex + 2]) && input[callIndex + 2].role === 'user');
        assert.match(JSON.stringify(input), /test-encrypted/);
      } else {
        assert.ok(Array.isArray(request.messages));
        const messages = request.messages;
        assert.deepEqual(
          messages.map((message) => {
            assert.ok(isRecord(message));
            return message.role;
          }),
          ['user', 'assistant', 'user'],
        );
        assert.ok(isRecord(messages[2]) && Array.isArray(messages[2].content));
        const resultAndQuestion = messages[2].content;
        assert.ok(
          resultAndQuestion.some((part) => /call_final/.test(JSON.stringify(part))),
          JSON.stringify(request),
        );
        assert.ok(
          resultAndQuestion.some((part) => /Explain that answer/.test(JSON.stringify(part))),
        );
        assert.match(JSON.stringify(messages[1]), /test-signature/);
      }
    });
  }
});
