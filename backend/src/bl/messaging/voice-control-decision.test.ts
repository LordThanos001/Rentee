import assert from 'node:assert/strict';
import { it } from 'node:test';
import { MockLanguageModelV3 } from 'ai/test';
import { decideVoiceControl } from './voice-control-decision.ts';
import { agentConfig, agentModelId } from '../config-bridge.ts';

function modelReturning(text: string) {
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: 'text', text }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    }),
  });
}

const request = {
  delegationId: 'd1',
  text: 'Stop this task.',
  context: 'Earlier assistant said: cancel. Current task is still running.',
};

function run(text: string, signal = new AbortController().signal) {
  const model = modelReturning(text);
  const result = decideVoiceControl(request, signal, {
    getModel: async (engine) => {
      assert.equal(engine, agentModelId());
      return model;
    },
  });
  return { model, result };
}

for (const action of ['continue', 'yield', 'cancel', 'end']) {
  it(`validates structured ${action} through the real AI SDK`, async () => {
    const { model, result } = run(JSON.stringify({ action }));
    assert.deepEqual(await result, { action });
    const call = model.doGenerateCalls[0];
    assert.equal(call?.responseFormat?.type, 'json');
    assert.ok(call?.responseFormat?.schema);
    assert.equal(call?.tools, undefined);
    assert.equal(call?.maxOutputTokens, 2048);
    const prompt = JSON.stringify(call?.prompt);
    assert.ok(prompt.includes('Earlier assistant said'));
    assert.ok(prompt.includes('Stop this task.'));
  });
}

for (const text of [
  'cancel',
  '{"action":"delete"}',
  '{}',
  '{"action":null}',
  '{"action":"cancel","taskId":"other"}',
]) {
  it(`rejects invalid control output ${text}`, async () => {
    await assert.rejects(run(text).result);
  });
}

it('does not start model lookup when already aborted', async () => {
  await assert.rejects(
    decideVoiceControl(request, AbortSignal.abort(), {
      getModel: async () => assert.fail('Must not look up a model'),
    }),
    { name: 'AbortError' },
  );
});

it('passes configured main-model settings to the classifier request', async () => {
  const AGENT_CONFIG = agentConfig();
  const priorKeys = new Set(Object.keys(AGENT_CONFIG));
  const previous = {
    modelId: AGENT_CONFIG.modelId,
    reasoningEffort: AGENT_CONFIG.reasoningEffort,
    verbosity: AGENT_CONFIG.verbosity,
    processingTier: AGENT_CONFIG.processingTier,
  };
  try {
    AGENT_CONFIG.modelId = 'gpt-6-astra';
    AGENT_CONFIG.reasoningEffort = 'low';
    AGENT_CONFIG.verbosity = 'high';
    AGENT_CONFIG.processingTier = 'ultrafast';
    const { model, result } = run('{"action":"continue"}');
    assert.deepStrictEqual(await result, { action: 'continue' });
    assert.deepStrictEqual(model.doGenerateCalls[0]?.providerOptions, {
      openai: {
        forceReasoning: true,
        reasoningEffort: 'low',
        store: false,
        textVerbosity: 'high',
        serviceTier: 'ultrafast',
      },
    });
  } finally {
    AGENT_CONFIG.modelId = previous.modelId;
    AGENT_CONFIG.reasoningEffort = previous.reasoningEffort;
    AGENT_CONFIG.verbosity = previous.verbosity;
    AGENT_CONFIG.processingTier = previous.processingTier;
    if (!priorKeys.has('reasoningEffort')) {
      delete AGENT_CONFIG.reasoningEffort;
    }
    if (!priorKeys.has('verbosity')) {
      delete AGENT_CONFIG.verbosity;
    }
    if (!priorKeys.has('processingTier')) {
      delete AGENT_CONFIG.processingTier;
    }
  }
});
