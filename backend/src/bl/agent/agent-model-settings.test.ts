import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  defaultModelSettings,
  mergeModelSettings,
  promptCacheKeyFor,
  resolveAgentModelConfig,
  resolveRunModelSettings,
} from './agent-model-settings.ts';

describe('resolveAgentModelConfig', () => {
  it('selects Astra on Mantle with model and tier independently', () => {
    for (const processingTier of ['standard', 'ultrafast'] as const) {
      const resolved = resolveAgentModelConfig('openai.gpt-6-astra', {
        processingTier,
        reasoningEffort: 'low',
        verbosity: 'high',
      });
      assert.equal(resolved.modelId, 'openai.gpt-6-astra');
      assert.deepStrictEqual(resolved.modelSettings?.providerOptions.openai, {
        forceReasoning: true,
        store: false,
        reasoningEffort: 'low',
        textVerbosity: 'high',
        serviceTier: processingTier === 'standard' ? 'default' : 'ultrafast',
      });
    }
  });

  it('moves legacy Astra selections to Mantle, preserving an explicit tier override', () => {
    assert.equal(resolveAgentModelConfig('gpt-6-astra').modelId, 'openai.gpt-6-astra');
    assert.equal(resolveAgentModelConfig('gpt-6-astra-ultrafast').modelId, 'openai.gpt-6-astra');
    assert.equal(
      resolveAgentModelConfig('gpt-6-astra-ultrafast').modelSettings?.providerOptions.openai
        ?.serviceTier,
      'ultrafast',
    );
    assert.equal(
      resolveAgentModelConfig('gpt-6-astra-ultrafast', { processingTier: 'standard' }).modelSettings
        ?.providerOptions.openai?.serviceTier,
      'default',
    );
    for (const modelId of ['gpt-6-astra', 'openai.gpt-6-astra']) {
      assert.throws(
        () => resolveAgentModelConfig(modelId, { processingTier: 'fast' }),
        /processingTier/,
      );
    }
  });

  it('keeps omitted settings and unknown models usable without overrides', () => {
    for (const modelId of ['openai.gpt-6-astra', 'claude-sonnet-5', 'openai.gpt-6.1-sol']) {
      assert.deepStrictEqual(resolveAgentModelConfig(modelId), { modelId });
      assert.deepStrictEqual(resolveAgentModelConfig(modelId, {}), { modelId });
      assert.deepStrictEqual(
        resolveAgentModelConfig(modelId, {
          reasoningEffort: undefined,
          verbosity: undefined,
          processingTier: undefined,
        }),
        { modelId },
      );
    }
  });

  it('translates independent explicit OpenAI settings', () => {
    assert.deepStrictEqual(
      resolveAgentModelConfig('gpt-6-sol', {
        reasoningEffort: 'max',
        verbosity: 'low',
        processingTier: 'fast',
      }),
      {
        modelId: 'gpt-6-sol',
        modelSettings: {
          providerOptions: {
            openai: { reasoningEffort: 'max', textVerbosity: 'low', serviceTier: 'fast' },
          },
        },
      },
    );
    assert.deepStrictEqual(resolveAgentModelConfig('gpt-6-sol', { reasoningEffort: 'none' }), {
      modelId: 'gpt-6-sol',
      modelSettings: { providerOptions: { openai: { reasoningEffort: 'none' } } },
    });
    assert.deepStrictEqual(resolveAgentModelConfig('gpt-6-luna', { reasoningEffort: 'none' }), {
      modelId: 'gpt-6-luna',
      modelSettings: { providerOptions: { openai: { reasoningEffort: 'none' } } },
    });
    assert.deepStrictEqual(resolveAgentModelConfig('gpt-6.1-sol', { verbosity: 'medium' }), {
      modelId: 'gpt-6.1-sol',
      modelSettings: { providerOptions: { openai: { textVerbosity: 'medium' } } },
    });
  });

  it('keeps the Bedrock Mantle defaults under explicit settings', () => {
    assert.deepStrictEqual(
      resolveAgentModelConfig('openai.gpt-6-sol', { reasoningEffort: 'none' }),
      {
        modelId: 'openai.gpt-6-sol',
        modelSettings: {
          providerOptions: {
            openai: { forceReasoning: true, reasoningEffort: 'none', store: false },
          },
        },
      },
    );
    assert.deepStrictEqual(resolveAgentModelConfig('openai.gpt-6.1-sol', { verbosity: 'low' }), {
      modelId: 'openai.gpt-6.1-sol',
      modelSettings: {
        providerOptions: {
          openai: {
            forceReasoning: true,
            reasoningEffort: 'medium',
            store: false,
            textVerbosity: 'low',
          },
        },
      },
    });
  });

  it('translates Claude reasoning effort for the Bedrock and Anthropic routes', () => {
    assert.deepStrictEqual(
      resolveAgentModelConfig('global.anthropic.claude-opus-5-5', { reasoningEffort: 'low' }),
      {
        modelId: 'global.anthropic.claude-opus-5-5',
        modelSettings: {
          providerOptions: {
            anthropic: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'low' },
          },
        },
      },
    );
    assert.deepStrictEqual(resolveAgentModelConfig('claude-opus-5-5', { reasoningEffort: 'max' }), {
      modelId: 'claude-opus-5-5',
      modelSettings: {
        providerOptions: { anthropic: { thinking: { type: 'adaptive' }, effort: 'max' } },
      },
    });
  });

  it('keeps adaptive thinking when a Claude effort merges over the runtime defaults', () => {
    const owner = resolveAgentModelConfig('global.anthropic.claude-opus-5-5', {
      reasoningEffort: 'low',
    }).modelSettings;
    assert.deepStrictEqual(
      resolveRunModelSettings('global.anthropic.claude-opus-5-5', 'agent-a', owner)
        ?.providerOptions,
      { anthropic: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'low' } },
    );
  });

  it('rejects unsupported explicit model capabilities', () => {
    for (const [modelId, options, field] of [
      ['gpt-6-astra', { reasoningEffort: 'none' }, 'reasoningEffort'],
      ['gpt-6.1-sol', { reasoningEffort: 'none' }, 'reasoningEffort'],
      ['gpt-6-sol', { processingTier: 'ultrafast' }, 'processingTier'],
      ['gpt-6-luna', { processingTier: 'ultrafast' }, 'processingTier'],
      ['gpt-6.1-sol', { processingTier: 'ultrafast' }, 'processingTier'],
      ['claude-sonnet-5', { verbosity: 'high' }, 'verbosity'],
      ['claude-sonnet-5', { processingTier: 'fast' }, 'processingTier'],
      ['claude-opus-5-5', { reasoningEffort: 'none' }, 'reasoningEffort'],
      ['global.anthropic.claude-opus-5-5', { reasoningEffort: 'none' }, 'reasoningEffort'],
      [
        'global.anthropic.claude-opus-5-5',
        { reasoningEffort: 'low', verbosity: 'low' },
        'verbosity',
      ],
      ['openai.gpt-6.1-sol', { reasoningEffort: 'none' }, 'reasoningEffort'],
      ['openai.gpt-6-sol', { processingTier: 'fast' }, 'processingTier'],
      ['openai.claude-sonnet-5', { reasoningEffort: 'low' }, 'reasoningEffort'],
    ] as const) {
      assert.throws(
        () => resolveAgentModelConfig(modelId, options),
        (error: unknown) =>
          error instanceof Error &&
          error.message.includes(field) &&
          error.message.includes(modelId),
      );
    }
  });

  it('rejects malformed runtime values and unknown settings', () => {
    for (const options of [
      null,
      'low',
      [],
      { reasoningEffort: 1 },
      { reasoningEffort: 'off' },
      { verbosity: null },
      { processingTier: 'turbo' },
      { temperature: 0.5 },
    ]) {
      assert.throws(() => resolveAgentModelConfig('gpt-6-astra', options), /AGENT_CONFIG|config/i);
    }
  });
});

describe('per-agent cache key and settings merge', () => {
  it('derives a stable key within the provider limit, distinct per agent', () => {
    const key = promptCacheKeyFor('agent-a');
    assert.ok(key.length <= 64);
    assert.strictEqual(key, promptCacheKeyFor('agent-a'));
    assert.notStrictEqual(key, promptCacheKeyFor('agent-b'));
  });

  it('keeps store and forceReasoning when the owner sets only reasoningEffort', () => {
    const owner = resolveAgentModelConfig('gpt-6-astra', { reasoningEffort: 'low' }).modelSettings;
    const defaults = defaultModelSettings('openai.gpt-6-astra', 'agent-a');
    const snapshot = JSON.stringify([defaults, owner]);
    const merged = mergeModelSettings(defaults, owner);
    assert.deepStrictEqual(merged, {
      providerOptions: {
        openai: {
          forceReasoning: true,
          reasoningEffort: 'low',
          store: false,
          promptCacheKey: promptCacheKeyFor('agent-a'),
        },
      },
    });
    assert.strictEqual(JSON.stringify([defaults, owner]), snapshot);
  });

  it('gives direct OpenAI routes the key and leaves other providers without one', () => {
    assert.deepStrictEqual(defaultModelSettings('gpt-6-astra', 'agent-a'), {
      providerOptions: { openai: { promptCacheKey: promptCacheKeyFor('agent-a') } },
    });
    assert.strictEqual(defaultModelSettings('grok-4.3', 'agent-a'), undefined);
  });

  it('keeps a default when the owner leaves that field explicitly undefined', () => {
    const defaults = defaultModelSettings('openai.gpt-6-astra', 'agent-a');
    const owner = {
      providerOptions: { openai: { reasoningEffort: undefined, textVerbosity: 'low' } },
    };
    assert.deepStrictEqual(mergeModelSettings(defaults, owner), {
      providerOptions: {
        openai: {
          forceReasoning: true,
          reasoningEffort: 'medium',
          store: false,
          promptCacheKey: promptCacheKeyFor('agent-a'),
          textVerbosity: 'low',
        },
      },
    });
  });

  it('returns the other side untouched when one side is missing', () => {
    const owner = { providerOptions: { openai: { reasoningEffort: 'low' } } };
    assert.strictEqual(mergeModelSettings(undefined, owner), owner);
    assert.strictEqual(mergeModelSettings(undefined, undefined), undefined);
  });

  it('resolves identical settings on every call for one agent and model, carrying its cache key', () => {
    const owner = resolveAgentModelConfig('gpt-6-astra', { verbosity: 'low' }).modelSettings;
    assert.deepStrictEqual(
      resolveRunModelSettings('gpt-6-astra', 'agent-a', owner),
      resolveRunModelSettings('gpt-6-astra', 'agent-a', owner),
    );
    assert.strictEqual(
      resolveRunModelSettings('gpt-6-astra', 'agent-a', owner)?.providerOptions?.openai
        ?.promptCacheKey,
      promptCacheKeyFor('agent-a'),
    );
  });
  it('caps output at the model plan on every route, with or without provider defaults', () => {
    assert.deepStrictEqual(resolveRunModelSettings('grok-4.3', 'agent-a', undefined), {
      maxOutputTokens: 20_000,
    });
    assert.deepStrictEqual(resolveRunModelSettings('claude-sonnet-5', 'agent-a', undefined), {
      maxOutputTokens: 20_000,
      providerOptions: { anthropic: { thinking: { type: 'adaptive' } } },
    });
  });

  it('sends no output cap for a model whose output limit is unknown', () => {
    assert.deepStrictEqual(resolveRunModelSettings('some-unknown-model', 'agent-a', undefined), {
      providerOptions: { openai: { promptCacheKey: promptCacheKeyFor('agent-a') } },
    });
    const owner = { providerOptions: { openrouter: { usage: { include: true } } } };
    assert.strictEqual(resolveRunModelSettings('openrouter:vendor/model', 'agent-a', owner), owner);
  });

  it('gives every Claude model on Bedrock adaptive thinking with summarized reasoning', () => {
    for (const modelId of [
      'global.anthropic.claude-opus-5-5',
      'global.anthropic.claude-fable-5',
      'global.anthropic.claude-sonnet-5',
    ]) {
      assert.deepStrictEqual(
        resolveRunModelSettings(modelId, 'agent-a', undefined)?.providerOptions,
        { anthropic: { thinking: { type: 'adaptive', display: 'summarized' } } },
      );
    }
  });
});
