import assert from 'node:assert';
import { describe, it } from 'node:test';
import { TurnModelRoute } from './turn-model-route.ts';

const OPUS = 'global.anthropic.claude-opus-5-5';
const LUNA = 'openai.gpt-6-luna';

function route(replies: Array<Response | Error>) {
  const requests: Array<{ url: string; accessKey: string | null }> = [];
  let clock = 0;
  const instance = new TurnModelRoute({
    gatewayBaseUrl: 'https://platform.test/api/gateway',
    accessKey: 'key-1',
    now: () => clock,
    fetch: async (url, init) => {
      requests.push({
        url: String(url),
        accessKey: new Headers(init?.headers).get('x-access-key'),
      });
      const reply = replies.shift();
      if (!reply || reply instanceof Error) throw reply ?? new Error('no reply');
      return reply;
    },
  });
  return {
    instance,
    requests,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const answer = (modelId: string) => Response.json({ modelId });

describe('TurnModelRoute', () => {
  it('uses the configured model until the platform answers, then its answer', async () => {
    const { instance, requests } = route([answer(LUNA)]);
    assert.strictEqual(instance.modelFor(OPUS), OPUS);

    await instance.refresh(OPUS);

    assert.strictEqual(instance.modelFor(OPUS), LUNA);
    assert.deepStrictEqual(requests, [
      {
        url: `https://platform.test/api/gateway/model-route?model=${encodeURIComponent(OPUS)}`,
        accessKey: 'key-1',
      },
    ]);
  });

  it('returns to the configured model when the platform says so', async () => {
    const { instance } = route([answer(LUNA), answer(OPUS)]);
    await instance.refresh(OPUS);
    await instance.refresh(OPUS);
    assert.strictEqual(instance.modelFor(OPUS), OPUS);
  });

  it('keeps the last answer when a check fails or returns nothing usable', async () => {
    const { instance } = route([
      answer(LUNA),
      new Error('offline'),
      new Response('nope', { status: 503 }),
      Response.json({}),
    ]);
    await instance.refresh(OPUS);
    await instance.refresh(OPUS);
    await instance.refresh(OPUS);
    await instance.refresh(OPUS);
    assert.strictEqual(instance.modelFor(OPUS), LUNA);
  });

  it('applies an answer only to the model it was asked about', async () => {
    const { instance } = route([answer(LUNA)]);
    await instance.refresh(OPUS);
    assert.strictEqual(instance.modelFor('gemini-3.7-flash'), 'gemini-3.7-flash');
  });

  it('shares one request between concurrent refreshes', async () => {
    const { instance, requests } = route([answer(LUNA)]);
    await Promise.all([instance.refresh(OPUS), instance.refresh(OPUS)]);
    assert.strictEqual(requests.length, 1);
  });

  it('asks again only when the answer is older than 30 seconds', async () => {
    const { instance, requests, advance } = route([answer(LUNA), answer(OPUS)]);
    await instance.refreshIfStale(OPUS);
    advance(29_000);
    await instance.refreshIfStale(OPUS);
    assert.strictEqual(requests.length, 1);
    advance(2_000);
    await instance.refreshIfStale(OPUS);
    assert.strictEqual(requests.length, 2);
  });

  it('gives a replacement turn the default settings, and keeps owner settings otherwise', async () => {
    const configured = {
      modelId: OPUS,
      modelSettings: { providerOptions: { anthropic: { effort: 'low' } } },
    };
    const { instance } = route([answer(LUNA)]);
    assert.strictEqual(instance.inferenceFor(configured), configured);
    await instance.refresh(OPUS);
    assert.deepStrictEqual(instance.inferenceFor(configured), { modelId: LUNA });
  });
});
