import { describe, it } from 'node:test';
import assert from 'node:assert';
import { excludedMessageTypesFor } from '../agent/agent-library.ts';
import {
  resolveContextPlan,
  resolveHistoryPolicy,
  resolveModelLimits,
} from './model-context-plan.ts';

describe('resolveModelLimits', () => {
  const TABLE: ReadonlyArray<
    readonly [string, number, number, { reserveTokens: number; triggerRatio: number }]
  > = [
    ['claude-sonnet-5', 1_000_000, 128_000, { reserveTokens: 15_000, triggerRatio: 0.8 }],
    [
      'global.anthropic.claude-opus-5',
      1_000_000,
      128_000,
      { reserveTokens: 15_000, triggerRatio: 0.8 },
    ],
    ['claude-opus-4-5', 200_000, 65_536, { reserveTokens: 50_000, triggerRatio: 0.75 }],
    [
      'global.anthropic.claude-opus-4-5-20251101-v1:0',
      200_000,
      65_536,
      { reserveTokens: 50_000, triggerRatio: 0.75 },
    ],
    ['gemini-3.5-flash', 1_048_576, 65_536, { reserveTokens: 100_000, triggerRatio: 0.8 }],
    ['google/gemini-3.7-flash', 1_048_576, 65_536, { reserveTokens: 100_000, triggerRatio: 0.8 }],
    ['gpt-5.4', 200_000, 32_768, { reserveTokens: 40_000, triggerRatio: 0.8 }],
    ['openai.gpt-6.1-sol', 272_000, 128_000, { reserveTokens: 40_000, triggerRatio: 0.8 }],
    ['grok-4.3', 256_000, 32_768, { reserveTokens: 40_000, triggerRatio: 0.8 }],
  ];

  for (const [model, contextWindowTokens, maxOutputTokens, truncationPolicy] of TABLE) {
    it(`${model}: window ${contextWindowTokens}, output ${maxOutputTokens}`, () => {
      assert.deepStrictEqual(resolveModelLimits(model), {
        contextWindowTokens,
        maxOutputTokens,
        truncationPolicy,
      });
    });
  }

  for (const model of ['some-unknown-model', 'openrouter:vendor/model']) {
    it(`${model}: fallback has no known output limit`, () => {
      assert.deepStrictEqual(resolveModelLimits(model), {
        contextWindowTokens: 200_000,
        truncationPolicy: { reserveTokens: 40_000, triggerRatio: 0.8 },
      });
    });
  }
});

describe('resolveContextPlan', () => {
  const TABLE: ReadonlyArray<readonly [string, number, number, number]> = [
    ['claude-sonnet-5', 20_000, 350_000, 200_000],
    ['global.anthropic.claude-sonnet-5', 20_000, 350_000, 200_000],
    ['claude-opus-4-5', 20_000, 180_000, 135_000],
    ['gemini-3.5-flash', 20_000, 350_000, 200_000],
    ['gpt-5.4', 20_000, 180_000, 144_000],
    ['openai.gpt-6.1-sol', 20_000, 252_000, 200_000],
    ['grok-4.3', 20_000, 236_000, 196_000],
  ];

  for (const [model, maxOutputTokens, contextBudgetTokens, triggerTokens] of TABLE) {
    it(`${model}: output ${maxOutputTokens}, budget ${contextBudgetTokens}, trigger ${triggerTokens}`, () => {
      assert.deepStrictEqual(resolveContextPlan(model), {
        maxOutputTokens,
        contextBudgetTokens,
        triggerTokens,
        keepRecentTokens: 30_000,
      });
    });
  }

  for (const model of ['some-unknown-model', 'openrouter:vendor/model']) {
    it(`${model}: no output cap, unchanged 200k budget / 160k trigger`, () => {
      assert.deepStrictEqual(resolveContextPlan(model), {
        contextBudgetTokens: 200_000,
        triggerTokens: 160_000,
        keepRecentTokens: 30_000,
      });
    });
  }
});

describe('resolveHistoryPolicy', () => {
  const TABLE: ReadonlyArray<readonly [string, string, boolean, string[]]> = [
    ['claude-opus-4-5', 'anthropic', false, []],
    ['global.anthropic.claude-opus-4-5-20251101-v1:0', 'anthropic', false, []],
    ['claude-sonnet-5', 'anthropic', false, []],
    ['global.anthropic.claude-sonnet-5', 'anthropic', false, []],
    ['google/gemini-3.7-flash', 'google', false, ['reasoning']],
    ['gemini-3.5-flash', 'google', false, ['reasoning']],
    ['gpt-5.4', 'openai', true, []],
    ['gpt-6.1-sol', 'openai', true, []],
    ['gpt-6-astra', 'openai', true, []],
    ['openai.gpt-6.1-sol', 'openai', true, []],
    ['grok-4.3', 'xai', false, ['reasoning']],
    ['some-unknown-model', 'unknown', false, []],
  ];

  for (const [model, vendor, reasoningReplay, excluded] of TABLE) {
    it(`${model}: ${vendor}, reasoning replay ${reasoningReplay}, excludes [${excluded.join(', ')}]`, () => {
      const policy = resolveHistoryPolicy(model);
      assert.deepStrictEqual(policy, { vendor, reasoningReplay });
      assert.deepStrictEqual(
        excludedMessageTypesFor(policy.vendor, policy.reasoningReplay),
        excluded,
      );
    });
  }
});
