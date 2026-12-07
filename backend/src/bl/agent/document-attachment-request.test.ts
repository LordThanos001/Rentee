import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ModelMessage } from '@ai-sdk/provider-utils';
import { generateText, streamText } from 'ai';
import { z } from 'zod';
import AgentState from '../../../vendor/agent-library/core/agent-state.ts';
import { TurnInputProcessor } from '../../../vendor/agent-library/defaults/processors/turn-input.processor.ts';
import { wrapModelWithKernelMiddlewares } from '../../../vendor/agent-library/kernel/middlewares/stack.ts';
import { convertToolOutputToModelOutput } from '../../../vendor/agent-library/runners/tool-loop-agent/tool-loop-agent.tool-output.ts';
import { isRecord } from '../../util/type-guards.ts';
import { ModelProviderService } from './model-provider.service.ts';

const PDF_BASE64 = Buffer.from('%PDF-1.7\nSynthetic request-shaping fixture').toString('base64');
const PDF_DATA_URL = `data:application/pdf;base64,${PDF_BASE64}`;
const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgo=';
const CAPTURE_STOP = 'Offline document request captured';
const DOCUMENT_TYPES = [
  ['text/csv', 'csv'],
  ['application/msword', 'doc'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.ms-excel', 'xls'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
  ['text/html', 'html'],
  ['text/plain', 'txt'],
  ['text/markdown', 'md'],
] as const;
type Scenario = 'fresh' | 'history-and-tool' | (typeof DOCUMENT_TYPES)[number][1];

function filePayloads(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.flatMap(filePayloads);
  }
  if (!isRecord(value)) {
    return [];
  }
  if (value.type === 'input_file' || value.type === 'document') {
    return [value];
  }
  return Object.values(value).flatMap(filePayloads);
}

function freezeMessages(value: unknown): void {
  if (typeof value !== 'object' || value === null) {
    return;
  }
  for (const child of Object.values(value)) {
    freezeMessages(child);
  }
  Object.freeze(value);
}

async function messagesFor(scenario: Scenario): Promise<ModelMessage[]> {
  if (scenario === 'fresh') {
    return [
      await new TurnInputProcessor().buildUserTurnMessage({
        instruction: 'Read these files',
        attachments: [
          { name: 'Résumé_v2.PDF', type: 'application/pdf', data: PDF_BASE64, updateTms: 0 },
          { name: 'second.pdf', type: 'application/pdf', data: PDF_BASE64, updateTms: 0 },
          {
            name: 'notes.txt',
            type: 'text/plain',
            data: Buffer.from('Extracted text').toString('base64'),
            updateTms: 0,
          },
          { name: 'photo.png', type: 'image/png', data: PNG_DATA_URL, updateTms: 0 },
        ],
      }),
    ];
  }
  const documentType = DOCUMENT_TYPES.find(([, extension]) => extension === scenario);
  if (documentType) {
    return [
      { role: 'user', content: 'Read this document' },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'read_1_ap_aaaaaaaa', toolName: 'read_pdf', input: {} },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'read_1_ap_aaaaaaaa',
            toolName: 'read_pdf',
            output: convertToolOutputToModelOutput({
              type: 'file',
              file: {
                data: Buffer.from(PDF_BASE64, 'base64'),
                mediaType: documentType[0],
                filename: 'Résumé_v2',
              },
            }),
          },
        ],
      },
      { role: 'user', content: 'Continue with this text-only message' },
    ];
  }
  return [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Review this PDF' },
        { type: 'file', mediaType: 'application/pdf', filename: 'legacy_cv', data: PDF_DATA_URL },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', toolCallId: 'read_1_ap_aaaaaaaa', toolName: 'read_pdf', input: {} },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'read_1_ap_aaaaaaaa',
          toolName: 'read_pdf',
          output: {
            type: 'content',
            value: [
              {
                type: 'file-data',
                mediaType: 'application/pdf',
                filename: 'tool_cv',
                data: PDF_BASE64,
              },
            ],
          },
        },
      ],
    },
    { role: 'assistant', content: 'Previous attempt failed' },
    { role: 'user', content: 'Continue with this text-only message' },
  ];
}

describe('native document requests through the runtime model factory and vendored kernel', () => {
  for (const modelId of [
    'openai.gpt-6.1-sol',
    'gpt-6.1-sol',
    'global.anthropic.claude-sonnet-4-6',
  ]) {
    for (const mode of ['generate', 'stream']) {
      for (const scenario of [
        'fresh',
        'history-and-tool',
        ...DOCUMENT_TYPES.map(([, extension]) => extension),
      ] as const) {
        it(`${modelId}: ${mode} ${scenario}`, async (t) => {
          const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
          t.mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
            assert.equal(typeof init?.body, 'string');
            const body: unknown = JSON.parse(String(init?.body));
            assert.ok(isRecord(body));
            requests.push({ url: String(input), body });
            return Response.json(
              {
                message: CAPTURE_STOP,
                error: {
                  message: CAPTURE_STOP,
                  type: 'invalid_request_error',
                  code: 'capture_only',
                },
              },
              { status: 400, headers: { 'x-amzn-errortype': 'ValidationException' } },
            );
          });
          const service = new ModelProviderService({ baseUrl: 'https://gateway.test/api/gateway' });
          const model = wrapModelWithKernelMiddlewares({
            model: await service.getModel(modelId),
            ctx: { state: AgentState.createTurn({ kernel: { conversationHistory: [] } }) },
            middlewares: [],
          });
          const messages = await messagesFor(scenario);
          const original = structuredClone(messages);
          freezeMessages(messages);
          const options = {
            model,
            messages,
            maxRetries: 0,
            tools: { read_pdf: { inputSchema: z.object({}) } },
          };
          if (mode === 'generate') {
            await assert.rejects(generateText(options), new RegExp(CAPTURE_STOP));
          } else {
            const result = streamText({ ...options, onError: () => {} });
            const errors: unknown[] = [];
            for await (const part of result.fullStream) {
              if (part.type === 'error') {
                errors.push(part.error);
              }
            }
            assert.equal(errors.length, 1);
            assert.ok(errors[0] instanceof Error);
            assert.match(errors[0].message, new RegExp(CAPTURE_STOP));
          }

          assert.deepEqual(messages, original, 'canonical history is immutable');
          assert.equal(requests.length, 1);
          const { url, body } = requests[0];
          const files = filePayloads(body);
          const documentType = DOCUMENT_TYPES.find(([, extension]) => extension === scenario);
          const claude = modelId.startsWith('global.anthropic.');
          if (documentType) {
            const [mediaType, extension] = documentType;
            if (claude) {
              assert.match(url, /\/invoke(?:-with-response-stream)?$/);
              assert.deepEqual(files, [], 'Anthropic Messages carries only PDF tool documents');
            } else {
              assert.match(url, /\/responses$/);
              assert.equal(files.length, 1);
              assert.equal(files[0].filename, `Résumé_v2.${extension}`);
              assert.equal(files[0].file_data, `data:${mediaType};base64,${PDF_BASE64}`);
            }
            return;
          }
          assert.equal(files.length, 2);
          if (claude) {
            assert.match(url, /\/invoke(?:-with-response-stream)?$/);
            assert.deepEqual(
              files.map((file) => file.title),
              scenario === 'fresh' ? ['Résumé_v2.pdf', 'second.pdf'] : ['legacy_cv.pdf', undefined],
            );
            for (const file of files) {
              assert.deepEqual(file.source, {
                type: 'base64',
                media_type: 'application/pdf',
                data: PDF_BASE64,
              });
            }
          } else {
            assert.match(url, /\/responses$/);
            assert.deepEqual(
              files.map((file) => file.filename),
              scenario === 'fresh'
                ? ['Résumé_v2.pdf', 'second.pdf']
                : ['legacy_cv.pdf', 'tool_cv.pdf'],
            );
            for (const file of files) {
              assert.equal(file.file_data, PDF_DATA_URL);
            }
          }
          const serialized = JSON.stringify(body);
          assert.ok(
            !serialized.includes('read_1_ap_aaaaaaaa'),
            'internal tool IDs stay off the wire',
          );
          if (scenario === 'fresh') {
            assert.ok(serialized.includes('Extracted text'));
            assert.ok(serialized.includes('iVBORw0KGgo='), 'image bytes remain unchanged');
          }
        });
      }
    }
  }
});
