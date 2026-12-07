import { describe, it } from 'node:test';
import assert from 'node:assert';
import type { LanguageModelV3CallOptions } from '@ai-sdk/provider';
import type { TokenCountObservation } from '../../../vendor/agent-library/util/prepared-token-count.ts';
import { createTokenEstimator } from './token-estimator.factory.ts';

const CFG = { gatewayBaseUrl: 'https://gw.test/api/gateway', accessKey: 'k' };

describe('createTokenEstimator — family mapping', () => {
  for (const fixture of [
    {
      model: 'claude-sonnet-5',
      provider: 'anthropic',
      endpoint: '/anthropic/v1/messages/count_tokens',
      estimator: 'anthropic-count-tokens',
    },
    {
      model: 'global.anthropic.claude-sonnet-5',
      provider: 'bedrock.anthropic.messages',
      endpoint: '/anthropic/v1/messages/count_tokens',
      estimator: 'anthropic-count-tokens',
    },
    {
      model: 'gemini-3.5-flash',
      provider: 'google-vertex',
      endpoint: '/google-vertex/v1/publishers/google/models/gemini-3.5-flash:countTokens',
      estimator: 'gemini-count-tokens',
    },
    {
      model: 'gpt-5.4',
      provider: 'openai.responses',
      endpoint: '/openai/v1/responses/input_tokens',
      estimator: 'openai-count-tokens',
    },
  ]) {
    it(`${fixture.model} routes and memoizes the complete counted request`, async () => {
      const calls: string[] = [];
      const fetchFn: typeof fetch = async (url) => {
        calls.push(String(url));
        return new Response(JSON.stringify({ input_tokens: 42, totalTokens: 42 }));
      };
      const estimator = createTokenEstimator(fixture.model, { ...CFG, fetchFn });
      const prompt = [
        { role: 'user' as const, content: [{ type: 'text' as const, text: 'Hello' }] },
      ];
      const first = await estimator.estimate({ prompt }, fixture.model, fixture.provider);
      const second = await estimator.estimate(
        { prompt: structuredClone(prompt) },
        fixture.model,
        fixture.provider,
      );
      assert.equal(first.tokens, 42);
      assert.equal(first.estimator, fixture.estimator);
      assert.equal(second.reused, true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0], `${CFG.gatewayBaseUrl}${fixture.endpoint}`);
    });
  }

  it('marks Mantle Luna counting unavailable without changing retained reasoning', async () => {
    let requests = 0;
    const fetchFn: typeof fetch = async () => {
      requests++;
      return Response.json({ input_tokens: 42 });
    };
    const input: LanguageModelV3CallOptions = {
      providerOptions: { openai: { store: false } },
      prompt: [
        {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              text: '',
              providerOptions: {
                agentplace: { reasoningOrigin: 'bedrock-mantle.responses:openai.gpt-6-luna' },
                openai: {
                  itemId: 'rs-runtime',
                  reasoningEncryptedContent: 'opaque-runtime-reasoning',
                },
              },
            },
          ],
        },
      ],
    };
    const original = structuredClone(input);
    const counter = createTokenEstimator('openai.gpt-6-luna', { ...CFG, fetchFn });
    const result = await counter.estimate(input, 'openai.gpt-6-luna', 'bedrock-mantle.responses');
    assert.equal(result.source, 'heuristic');
    assert.equal(result.fallbackReason, 'unsupported-endpoint');
    assert.ok(result.tokens > 0);
    assert.equal(requests, 0);
    assert.deepStrictEqual(input, original);
    const direct = await createTokenEstimator('gpt-6-luna', { ...CFG, fetchFn }).estimate(
      { prompt: [{ role: 'user', content: [{ type: 'text', text: 'Continue' }] }] },
      'gpt-6-luna',
      'openai.responses',
    );
    assert.equal(direct.source, 'api');
    assert.equal(direct.tokens, 42);
    assert.equal(requests, 1);
  });

  it('bedrock-hosted model counts via the anthropic endpoint with the mapped model id', async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const fetchFn = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body) });
      return new Response(JSON.stringify({ input_tokens: 8 }), { status: 200 });
    }) as typeof fetch;

    const estimator = createTokenEstimator('global.anthropic.claude-sonnet-5', {
      ...CFG,
      fetchFn,
    });
    const result = await estimator.estimate(
      { prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] },
      'global.anthropic.claude-sonnet-5',
      'bedrock.anthropic.messages',
    );

    assert.strictEqual(result.tokens, 8);
    assert.strictEqual(result.estimator, 'anthropic-count-tokens');
    assert.strictEqual(
      calls[0].url,
      'https://gw.test/api/gateway/anthropic/v1/messages/count_tokens',
    );
    assert.strictEqual(JSON.parse(calls[0].body).model, 'claude-sonnet-5');
  });
  it('counts deferred Bedrock Claude definitions through the verified Anthropic route', async () => {
    let calls = 0;
    const fetchFn: typeof fetch = async () => {
      calls++;
      return new Response(JSON.stringify({ input_tokens: 42 }), { status: 200 });
    };
    const estimator = createTokenEstimator('global.anthropic.claude-opus-5-5', { ...CFG, fetchFn });
    const result = await estimator.estimate(
      {
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        tools: [
          {
            type: 'function',
            name: 'web_search',
            inputSchema: { type: 'object' },
            providerOptions: { anthropic: { deferLoading: true } },
          },
        ],
      },
      'global.anthropic.claude-opus-5-5',
      'bedrock.anthropic.messages',
    );
    assert.deepStrictEqual(
      [result.source, result.fallbackReason, calls],
      ['api-surrogate', undefined, 1],
    );
  });

  it('unsupported routes fall back without issuing a counting request', async () => {
    for (const model of ['grok-4.3', 'openrouter:foo/bar', 'mystery-model']) {
      let calls = 0;
      const fetchFn: typeof fetch = async () => {
        calls++;
        throw new Error('Unexpected count request');
      };
      const estimator = createTokenEstimator(model, { ...CFG, fetchFn });
      const result = await estimator.estimate(
        { prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] },
        model,
        'unsupported',
      );
      assert.equal(result.source, 'heuristic');
      assert.equal(calls, 0);
    }
  });
});

describe('gateway count-tokens client', () => {
  it('POSTs to the anthropic count_tokens endpoint with X-Access-Key', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ input_tokens: 42 }), { status: 200 });
    }) as typeof fetch;

    const { anthropicClient } = await import('./token-estimator.factory.ts');
    const client = anthropicClient(CFG.gatewayBaseUrl, CFG.accessKey, fetchFn);
    const result = await client.countTokens({ model: 'claude-sonnet-5', messages: [] });

    assert.strictEqual(result.input_tokens, 42);
    assert.strictEqual(
      calls[0].url,
      'https://gw.test/api/gateway/anthropic/v1/messages/count_tokens',
    );
    const headers = calls[0].init.headers as Record<string, string>;
    assert.strictEqual(headers['X-Access-Key'], 'k');
  });

  it('throws on non-200 so the estimator falls back to heuristic', async () => {
    const fetchFn = (async () => new Response('nope', { status: 500 })) as typeof fetch;
    const { anthropicClient } = await import('./token-estimator.factory.ts');
    const client = anthropicClient(CFG.gatewayBaseUrl, CFG.accessKey, fetchFn);
    await assert.rejects(() => client.countTokens({ model: 'm', messages: [] }));
  });
});

const COUNT_INPUT = {
  prompt: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }] }],
};

describe('gateway factory failure compatibility', () => {
  for (const fixture of [
    {
      model: 'claude-sonnet-5',
      provider: 'anthropic',
      status: 401,
      reason: 'authorization-failure',
    },
    {
      model: 'claude-sonnet-5',
      provider: 'anthropic',
      status: 403,
      reason: 'authorization-failure',
    },
    { model: 'gemini-3.5-flash', provider: 'google-vertex', status: 429, reason: 'rate-limit' },
    { model: 'gpt-5.4', provider: 'openai.responses', status: 404, reason: 'configuration-error' },
  ]) {
    it(`${fixture.model} status ${fixture.status} preserves recovery classification`, async () => {
      const fetchFn: typeof fetch = async () =>
        new Response(
          JSON.stringify({ error: { type: 'model_not_found', message: 'sensitive prompt' } }),
          { status: fixture.status, headers: { 'retry-after': '2', 'x-request-id': 'req-42' } },
        );
      const result = await createTokenEstimator(fixture.model, { ...CFG, fetchFn }).estimate(
        COUNT_INPUT,
        fixture.model,
        fixture.provider,
        {},
      );
      assert.strictEqual(result.source, 'heuristic');
      assert.strictEqual(result.fallbackReason, fixture.reason);
      assert.strictEqual(result.countErrorStatus, fixture.status);
      assert.strictEqual(result.countRequestId, 'req-42');
      assert.strictEqual(result.countErrorType, 'model_not_found');
      if (fixture.status === 429) assert.strictEqual(result.retryAfterMs, 2000);
    });
  }

  for (const fixture of [
    { model: 'claude-sonnet-5', provider: 'anthropic' },
    { model: 'gemini-3.5-flash', provider: 'google-vertex' },
    { model: 'gpt-5.4', provider: 'openai.responses' },
  ]) {
    it(`${fixture.model} labels malformed JSON and null count responses`, async () => {
      for (const body of ['{', 'null']) {
        const fetchFn: typeof fetch = async () =>
          new Response(body, {
            status: 200,
            headers: { 'x-request-id': 'bad-42' },
          });
        const result = await createTokenEstimator(fixture.model, { ...CFG, fetchFn }).estimate(
          COUNT_INPUT,
          fixture.model,
          fixture.provider,
          {},
        );
        assert.strictEqual(result.source, 'heuristic');
        assert.strictEqual(result.fallbackReason, 'invalid-response');
        assert.strictEqual(result.countRequestId, 'bad-42');
      }
    });
  }

  it('passes owner cancellation through the factory to fetch and rejects without fallback', async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const fetchFn: typeof fetch = async (_url, init) => {
      const signal = init?.signal;
      assert.ok(signal);
      started.resolve(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    const controller = new AbortController();
    const result = createTokenEstimator('claude-sonnet-5', { ...CFG, fetchFn }).estimate(
      { ...COUNT_INPUT, abortSignal: controller.signal },
      'claude-sonnet-5',
      'anthropic',
      {},
    );
    const fetchSignal = await started.promise;
    controller.abort(new Error('owner cancelled'));
    await assert.rejects(result, /owner cancelled/);
    assert.strictEqual(fetchSignal.aborted, true);
  });
});

it('gateway count results and observations omit unsafe request IDs', async () => {
  for (const status of [503, 200]) {
    const events: TokenCountObservation[] = [];
    const fetchFn: typeof fetch = async () =>
      new Response('{', { status, headers: { 'x-request-id': 'private prompt text' } });
    const result = await createTokenEstimator('claude-sonnet-5', { ...CFG, fetchFn }).estimate(
      COUNT_INPUT,
      'claude-sonnet-5',
      'anthropic',
      {},
      { purpose: 'final', onObservation: (event) => events.push(event) },
    );
    assert.equal(result.countRequestId, undefined);
    assert.deepStrictEqual(
      events.map((event) => event.kind),
      ['operation', 'consumption'],
    );
    for (const event of events) {
      assert.equal(event.requestId, undefined);
    }
  }
});
