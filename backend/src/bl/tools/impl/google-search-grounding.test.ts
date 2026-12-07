import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { createVertex } from '@ai-sdk/google-vertex';
import { AgentState } from '../../agent/agent-library.ts';
import { WebSearchFallbackTool } from './web-search-fallback.tool.ts';
import { DeepWebSearchTool } from './deep-web-search.tool.ts';

const SOURCE_URL = 'https://example.com/treatments';
const ANSWER = 'The clinic offers facial treatments.';

function context(abortSignal?: AbortSignal) {
  return {
    toolCallId: 'search-1',
    abortSignal,
    runner: {
      abortSignal,
      state: AgentState.createTurn({
        kernel: { conversationHistory: [], responseId: 'turn-1' },
        app: {},
      }),
    },
  };
}

function fixture(t: TestContext, grounded = true) {
  const requests: unknown[] = [];
  const vertex = createVertex({
    apiKey: 'test-key',
    fetch: async (_url, init) => {
      assert.equal(typeof init?.body, 'string');
      requests.push(JSON.parse(String(init.body)));
      return Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: grounded ? ANSWER : `[Invented](${SOURCE_URL})` }],
            },
            finishReason: 'STOP',
            groundingMetadata: grounded
              ? { groundingChunks: [{ web: { uri: SOURCE_URL, title: 'Clinic' } }] }
              : { webSearchQueries: ['clinic treatments'] },
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
      });
    },
  });
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Redirect unavailable');
  });
  return { provider: vertex, requests };
}

for (const Tool of [WebSearchFallbackTool, DeepWebSearchTool]) {
  describe(Tool.name, () => {
    it('accepts grounded text without a function call and preserves date filters', async (t) => {
      const { provider, requests } = fixture(t);
      const result = await new Tool({ provider }).execute(
        {
          query: 'clinic treatments',
          start_time: '2026-09-01T00:00:00Z',
          end_time: '2026-09-30T00:00:00Z',
        },
        context(),
      );

      assert.ok(String(result.output).startsWith(ANSWER));
      if (Tool === WebSearchFallbackTool) {
        assert.deepStrictEqual(result.uiProps, {
          currentSearch: 'clinic treatments',
          sources: [{ url: SOURCE_URL, title: 'Clinic' }],
        });
        assert.match(
          String(result.output),
          /Sources:\n- \[Clinic\]\(https:\/\/example.com\/treatments\)/,
        );
      } else {
        assert.deepStrictEqual(result.uiProps?.sources, [
          { url: SOURCE_URL, domain: 'example.com', title: 'Clinic' },
        ]);
      }
      assert.equal(requests.length, 1);
      const request = requests[0];
      assert.ok(request && typeof request === 'object' && 'tools' in request);
      assert.deepStrictEqual(request.tools, [
        {
          googleSearch: {
            timeRangeFilter: {
              startTime: '2026-09-01T00:00:00Z',
              endTime: '2026-09-30T00:00:00Z',
            },
          },
        },
      ]);
    });

    it('does not pass ungrounded text or model-written links off as search results', async (t) => {
      const { provider } = fixture(t, false);
      const result = await new Tool({ provider }).execute(
        { query: 'clinic treatments' },
        context(),
      );
      assert.match(String(result.output), /no verifiable sources/);
      assert.doesNotMatch(String(result.output), /Invented/);
      if (Tool === DeepWebSearchTool) assert.deepStrictEqual(result.uiProps?.sources, []);
    });

    it('does not call the provider after cancellation', async (t) => {
      const { provider, requests } = fixture(t);
      const result = await new Tool({ provider }).execute(
        { query: 'clinic treatments' },
        context(AbortSignal.abort()),
      );
      assert.match(String(result.output), /canceled/);
      assert.deepStrictEqual(requests, []);
    });
  });
}
