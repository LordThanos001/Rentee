import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { createBedrockMantle } from '@ai-sdk/amazon-bedrock/mantle';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { AwsV4Signer } from 'aws4fetch';
import { isRecord } from '../../util/type-guards.ts';
import { resolveAgentModelConfig, resolveRunModelSettings } from './agent-model-settings.ts';
import { ModelProviderService } from './model-provider.service.ts';

describe('Astra model and tier through the Mantle runtime provider', () => {
  it('uses updated gateway settings after a Mantle provider has been cached', async (t) => {
    const requests: { url: string; accessKey: string | null }[] = [];
    t.mock.method(
      globalThis,
      'fetch',
      async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(input),
          accessKey: new Headers(init?.headers).get('x-access-key'),
        });
        return Response.json(completedResponse('openai.gpt-6-astra'));
      },
    );
    const service = new ModelProviderService();
    for (const gateway of ['first', 'second']) {
      service.updateConfig({ baseUrl: `https://${gateway}.invalid`, accessKey: gateway });
      const config = resolveAgentModelConfig('openai.gpt-6-astra', { processingTier: 'ultrafast' });
      const model = await service.getModel(config.modelId);
      await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Ready?' }] }],
        ...config.modelSettings,
      });
    }
    assert.deepEqual(requests, [
      {
        url: 'https://first.invalid/amazon-bedrock-mantle/openai/v1/responses',
        accessKey: 'first',
      },
      {
        url: 'https://second.invalid/amazon-bedrock-mantle/openai/v1/responses',
        accessKey: 'second',
      },
    ]);
  });

  for (const dynamicCredentials of [false, true]) {
    it(`signs the transmitted body with dynamicCredentials=${dynamicCredentials}`, async () => {
      const credentials = {
        accessKeyId: 'fixture-access',
        secretAccessKey: 'fixture-secret',
        sessionToken: 'fixture-session',
      };
      const tiers: unknown[] = [];
      const model = createBedrockMantle({
        apiKey: '',
        region: 'us-east-1',
        ...(dynamicCredentials ? { credentialProvider: async () => credentials } : credentials),
        fetch: async (input, init) => {
          assert.ok(typeof init?.body === 'string');
          const headers = new Headers(init.headers);
          const signature = headers.get('authorization');
          headers.delete('authorization');
          const signed = await new AwsV4Signer({
            url: String(input),
            method: 'POST',
            body: init.body,
            headers,
            region: 'us-east-1',
            service: 'bedrock-mantle',
            datetime: headers.get('x-amz-date') ?? undefined,
            ...credentials,
          }).sign();
          assert.equal(signature, signed.headers.get('authorization'));
          const body: unknown = JSON.parse(init.body);
          assert.ok(isRecord(body));
          tiers.push(body.service_tier);
          return Response.json(completedResponse('openai.gpt-6-astra'));
        },
      }).responses('openai.gpt-6-astra');
      for (const processingTier of ['standard', 'ultrafast'] as const) {
        const config = resolveAgentModelConfig('openai.gpt-6-astra', { processingTier });
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Ready?' }] }],
          ...config.modelSettings,
        });
      }
      assert.deepEqual(tiers, ['default', 'ultrafast']);
    });
  }

  for (const stream of [false, true]) {
    it(`keeps the model fixed while switching tiers with stream=${stream}`, async (t) => {
      const bodies: Record<string, unknown>[] = [];
      t.mock.method(
        globalThis,
        'fetch',
        async (input: string | URL | Request, init?: RequestInit) => {
          assert.equal(
            String(input),
            'https://gateway.invalid/amazon-bedrock-mantle/openai/v1/responses',
          );
          assert.equal(new Headers(init?.headers).get('x-access-key'), 'fixture-key');
          assert.ok(typeof init?.body === 'string');
          const body: unknown = JSON.parse(init.body);
          assert.ok(isRecord(body));
          bodies.push(body);
          const response = {
            ...completedResponse('openai.gpt-6-astra'),
            service_tier: body.service_tier,
          };
          if (stream) {
            return new Response(
              `data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`,
              {
                headers: { 'content-type': 'text/event-stream' },
              },
            );
          }
          return Response.json(response);
        },
      );
      const service = new ModelProviderService({
        baseUrl: 'https://gateway.invalid',
        accessKey: 'fixture-key',
      });
      const model = await service.getModel('openai.gpt-6-astra');
      for (const processingTier of ['ultrafast', 'standard'] as const) {
        const config = resolveAgentModelConfig('openai.gpt-6-astra', {
          processingTier,
          reasoningEffort: 'low',
          verbosity: 'high',
        });
        const options = {
          prompt: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Ready?' }] }],
          ...config.modelSettings,
        };
        if (stream) {
          const result = await model.doStream(options);
          for await (const part of result.stream) assert.notEqual(part.type, 'error');
        } else {
          await model.doGenerate(options);
        }
        const body = bodies.at(-1);
        assert.equal(body?.model, 'openai.gpt-6-astra');
        assert.equal(body?.service_tier, processingTier === 'standard' ? 'default' : 'ultrafast');
        assert.deepEqual(body?.reasoning, { effort: 'low' });
        assert.deepEqual(body?.text, { verbosity: 'high' });
        assert.equal(body?.store, false);
      }
      assert.equal(bodies.length, 2);
    });
  }
});

function completedResponse(model: string) {
  return {
    id: 'resp_test',
    object: 'response',
    created_at: 1,
    status: 'completed',
    model,
    output: [
      {
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Ready.', annotations: [] }],
      },
    ],
    usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
  };
}

function providerCapture(stream: boolean) {
  const bodies: unknown[] = [];
  const provider = createOpenAI({
    apiKey: 'fixture-key',
    baseURL: 'https://provider.invalid/v1',
    fetch: async (input, init) => {
      assert.equal(String(input), 'https://provider.invalid/v1/responses');
      assert.equal(typeof init?.body, 'string');
      assert.ok(typeof init?.body === 'string');
      bodies.push(JSON.parse(init.body));
      const response = completedResponse('gpt-6-astra');
      if (stream) {
        const events = [
          {
            type: 'response.created',
            response: { ...response, status: 'in_progress', output: [] },
          },
          {
            type: 'response.output_text.delta',
            item_id: 'msg_test',
            output_index: 0,
            content_index: 0,
            delta: 'Ready.',
          },
          { type: 'response.completed', response },
        ];
        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return Response.json(response);
    },
  });
  return { provider, bodies };
}

describe('agent inference settings through the pinned OpenAI SDK', () => {
  for (const stream of [false, true]) {
    for (const processingTier of ['standard', 'fast'] as const) {
      it(`serializes reasoning, verbosity and ${processingTier} with stream=${stream}`, async () => {
        const resolved = resolveAgentModelConfig('gpt-6-sol', {
          reasoningEffort: 'low',
          verbosity: 'high',
          processingTier,
        });
        const { provider, bodies } = providerCapture(stream);
        const model = provider.responses(resolved.modelId);
        const options = {
          prompt: [
            { role: 'user' as const, content: [{ type: 'text' as const, text: 'Say ready.' }] },
          ],
          ...resolved.modelSettings,
        };
        if (stream) {
          const result = await model.doStream(options);
          const deltas: string[] = [];
          for await (const chunk of result.stream) {
            assert.notEqual(chunk.type, 'error');
            if (chunk.type === 'text-delta') {
              deltas.push(chunk.delta);
            }
          }
          assert.equal(deltas.join(''), 'Ready.');
        } else {
          const result = await model.doGenerate(options);
          assert.ok(result.content.some((part) => part.type === 'text' && part.text === 'Ready.'));
        }
        assert.equal(bodies.length, 1);
        const body = bodies[0];
        assert.ok(isRecord(body));
        assert.deepEqual(body.reasoning, { effort: 'low' });
        assert.deepEqual(body.text, { verbosity: 'high' });
        assert.equal(body.model, 'gpt-6-sol');
        assert.equal(body.service_tier, processingTier === 'standard' ? 'default' : 'fast');
      });
    }
  }

  it('an explicit Standard setting overrides the legacy Ultrafast alias on the wire', async () => {
    const resolved = resolveAgentModelConfig('gpt-6-astra-ultrafast', {
      processingTier: 'standard',
    });
    const { provider, bodies } = providerCapture(false);
    await provider.responses(resolved.modelId).doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Ready?' }] }],
      ...resolved.modelSettings,
    });
    assert.equal(bodies.length, 1);
    assert.ok(isRecord(bodies[0]));
    assert.equal(bodies[0].model, 'openai.gpt-6-astra');
    assert.equal(bodies[0].service_tier, 'default');
  });

  it('sends reasoning effort none with the Bedrock Mantle defaults', async () => {
    const resolved = resolveAgentModelConfig('openai.gpt-6-sol', { reasoningEffort: 'none' });
    const { provider, bodies } = providerCapture(false);
    await provider.responses(resolved.modelId).doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Ready?' }] }],
      ...resolved.modelSettings,
    });
    assert.equal(bodies.length, 1);
    assert.ok(isRecord(bodies[0]));
    assert.equal(bodies[0].model, 'openai.gpt-6-sol');
    assert.deepEqual(bodies[0].reasoning, { effort: 'none' });
    assert.equal(bodies[0].store, false);
  });

  it('omitted settings remain omitted in the provider request', async () => {
    const resolved = resolveAgentModelConfig('gpt-6-sol');
    const { provider, bodies } = providerCapture(false);
    await provider.responses(resolved.modelId).doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Ready?' }] }],
      ...resolved.modelSettings,
    });
    assert.equal(bodies.length, 1);
    assert.ok(isRecord(bodies[0]));
    assert.equal(bodies[0].reasoning, undefined);
    assert.equal(bodies[0].text, undefined);
    assert.equal(bodies[0].service_tier, undefined);
  });
});

function gatewayCapture(t: TestContext) {
  const requests: { url: string; body: unknown }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    assert.ok(typeof init?.body === 'string');
    requests.push({ url: String(input), body: JSON.parse(init.body) });
    return Response.json({ message: 'captured' }, { status: 400 });
  });
  return requests;
}

function bodyCapture() {
  const bodies: unknown[] = [];
  const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
    assert.ok(typeof init?.body === 'string');
    bodies.push(JSON.parse(init.body));
    return Response.json({ message: 'captured' }, { status: 400 });
  };
  return { fetch, bodies };
}

const GATEWAY = { baseUrl: 'https://gateway.test/api/gateway', accessKey: 'agent-key' };

describe('Claude reasoning effort through the pinned Bedrock and Anthropic SDKs', () => {
  const prompt = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Ready?' }] }];

  it('sends adaptive thinking with the effort to Bedrock Anthropic Messages', async (t) => {
    const resolved = resolveAgentModelConfig('global.anthropic.claude-opus-5-5', {
      reasoningEffort: 'low',
    });
    const requests = gatewayCapture(t);
    const model = await new ModelProviderService(GATEWAY).getModel(resolved.modelId);
    await assert.rejects(async () => model.doGenerate({ prompt, ...resolved.modelSettings }));
    assert.equal(requests.length, 1);
    const [{ url, body }] = requests;
    assert.equal(
      url,
      'https://gateway.test/api/gateway/amazon-bedrock/model/global.anthropic.claude-opus-5-5/invoke',
    );
    assert.ok(isRecord(body));
    assert.equal(body.anthropic_version, 'bedrock-2023-05-31');
    assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized' });
    assert.deepEqual(body.output_config, { effort: 'low' });
  });

  it('sends adaptive thinking with the effort on the Anthropic API', async () => {
    const resolved = resolveAgentModelConfig('claude-opus-5-5', { reasoningEffort: 'low' });
    const { fetch, bodies } = bodyCapture();
    const provider = createAnthropic({ apiKey: 'fixture', fetch });
    await assert.rejects(async () =>
      provider.languageModel(resolved.modelId).doGenerate({ prompt, ...resolved.modelSettings }),
    );
    assert.equal(bodies.length, 1);
    assert.ok(isRecord(bodies[0]));
    assert.deepEqual(bodies[0].thinking, { type: 'adaptive' });
    assert.deepEqual(bodies[0].output_config, { effort: 'low' });
  });
});

describe('tool-input streaming through the pinned Bedrock and Anthropic SDKs', () => {
  const prompt = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Ready?' }] }];
  const renderTool = {
    type: 'function' as const,
    name: 'RenderSurface',
    inputSchema: { type: 'object' as const, properties: {} },
  };

  it('carries the streaming beta in the Bedrock Messages body next to the owner effort', async (t) => {
    const modelId = 'global.anthropic.claude-opus-5-5';
    const owner = resolveAgentModelConfig(modelId, { reasoningEffort: 'low' }).modelSettings;
    const settings = resolveRunModelSettings(modelId, 'agent-a', owner);
    const requests = gatewayCapture(t);
    const model = await new ModelProviderService(GATEWAY).getModel(modelId);
    await assert.rejects(async () =>
      model.doStream({ prompt, tools: [renderTool], providerOptions: settings?.providerOptions }),
    );
    assert.equal(requests.length, 1);
    const [{ url, body }] = requests;
    assert.match(url, /\/model\/global\.anthropic\.claude-opus-5-5\/invoke-with-response-stream$/);
    assert.ok(isRecord(body) && Array.isArray(body.tools) && isRecord(body.tools[0]));
    assert.deepEqual(body.anthropic_beta, ['fine-grained-tool-streaming-2025-05-14']);
    assert.equal(body.tools[0].eager_input_streaming, undefined);
    assert.deepEqual(body.output_config, { effort: 'low' });
  });

  it('marks an eager tool for input streaming on the Anthropic API whatever the call default', async () => {
    const { fetch, bodies } = bodyCapture();
    const provider = createAnthropic({ apiKey: 'fixture', fetch });
    await assert.rejects(async () =>
      provider.languageModel('claude-opus-5-5').doStream({
        prompt,
        tools: [
          renderTool,
          {
            ...renderTool,
            name: 'EagerTool',
            providerOptions: { anthropic: { eagerInputStreaming: true } },
          },
        ],
        providerOptions: { anthropic: { toolStreaming: false } },
      }),
    );
    assert.equal(bodies.length, 1);
    assert.ok(isRecord(bodies[0]));
    const tools = bodies[0].tools;
    assert.ok(Array.isArray(tools));
    const [plain, eager] = tools;
    assert.ok(isRecord(plain) && isRecord(eager));
    assert.equal(plain.eager_input_streaming, undefined);
    assert.equal(eager.eager_input_streaming, true);
  });
});
