import { describe, it } from 'node:test';
import assert from 'node:assert';
import type { LanguageModelV3, LanguageModelV3CallOptions } from '@ai-sdk/provider';
import { createContextManagement, logCacheObservation } from './context-management.config.ts';
import { AgentState } from '../agent/agent-library.ts';
import {
  InterleavedThinkingFixMiddleware,
  BrokenToolInputFixMiddleware,
  ReasoningStreamFixMiddleware,
  OpenAIClientToolSearchMiddleware,
  ToolResultDocumentMiddleware,
  CompactionMiddleware,
  CacheStrategyMiddleware,
  ContextBudgetGuardMiddleware,
} from '../agent/agent-library.ts';

/**
 * The deployed chain, in order.
 *
 * `InterleavedThinkingFixMiddleware` and `BrokenToolInputFixMiddleware` were
 * added when I1 was closed (deployed agents previously had neither, so a
 * truncated Bedrock generation went unrepaired). This test kept asserting the
 * old four-middleware stack and had been red since — the capability landed, its
 * pin did not.
 */
const EXPECTED_CHAIN = [
  InterleavedThinkingFixMiddleware,
  BrokenToolInputFixMiddleware,
  ReasoningStreamFixMiddleware,
  OpenAIClientToolSearchMiddleware,
  ToolResultDocumentMiddleware,
  CompactionMiddleware,
  CacheStrategyMiddleware,
  ContextBudgetGuardMiddleware,
] as const;

function assertChain(middlewares: readonly unknown[]): void {
  assert.strictEqual(
    middlewares.length,
    EXPECTED_CHAIN.length,
    `deployed chain length changed: expected ${EXPECTED_CHAIN.length}, got ${middlewares.length}. ` +
      'Order and membership are load-bearing — the repair middlewares must precede compaction, ' +
      'and the budget guard must run last',
  );
  EXPECTED_CHAIN.forEach((Middleware, index) => {
    assert.ok(
      middlewares[index] instanceof Middleware,
      `position ${index} must be ${Middleware.name}, got ${middlewares[index]?.constructor?.name}`,
    );
  });
}

function fakeStorage() {
  const writes: string[] = [];
  return {
    writes,
    writeFile: async (path: string) => {
      writes.push(path);
    },
  };
}

const fakeModel: LanguageModelV3 = {
  specificationVersion: 'v3',
  provider: 'test',
  modelId: 'test-model',
  supportedUrls: {},
  doGenerate: async () => {
    throw new Error('not used');
  },
  doStream: async () => {
    throw new Error('not used');
  },
};

const baseParams = {
  compactionScope: 'main',
  modelName: 'claude-sonnet-5',
  modelProvider: { getModel: async () => fakeModel },
  gatewayBaseUrl: 'https://gw.test/api/gateway',
  accessKey: 'k',
};

describe('createContextManagement', () => {
  it('returns the deployed middleware stack in order', () => {
    const cm = createContextManagement({
      compactionScope: 'main',
      ...baseParams,
      storage: fakeStorage() as never,
      sessionKey: 's1',
    });
    assertChain(cm.modelMiddlewares);
  });

  it('with a sessionKey, offloading uses builder-parity tuning', () => {
    const cm = createContextManagement({
      compactionScope: 'main',
      ...baseParams,
      storage: fakeStorage() as never,
      sessionKey: 's1',
    });
    assert.strictEqual(cm.fileFirstConfig?.offloadThreshold, 15_000);
    assert.strictEqual(cm.fileFirstConfig?.previewHeadLines, 20);
    assert.strictEqual(cm.fileFirstConfig?.previewTailLines, 10);
    assert.strictEqual(cm.fileFirstConfig?.previewLineMaxChars, 1000);
  });

  it('without a sessionKey, offloading is disabled', () => {
    const cm = createContextManagement({ ...baseParams, storage: fakeStorage() as never });
    assert.strictEqual(cm.fileFirstConfig, undefined);
  });

  it('fileFirstConfig.write goes through storage.writeFile', async () => {
    const storage = fakeStorage();
    const cm = createContextManagement({
      compactionScope: 'main',
      ...baseParams,
      storage: storage as never,
      sessionKey: 's1',
    });
    const ok = await cm.fileFirstConfig?.write('tool-results/s1/tc.txt', 'content');
    assert.strictEqual(ok, true);
    assert.deepStrictEqual(storage.writes, ['tool-results/s1/tc.txt']);
  });

  it('guards large tool schemas on heuristic-only routes', async () => {
    const cm = createContextManagement({
      ...baseParams,
      modelName: 'grok-4.3',
      storage: fakeStorage() as never,
    });
    const guard = cm.modelMiddlewares.at(-1);
    assert.ok(guard instanceof ContextBudgetGuardMiddleware);
    const state = AgentState.createTurn({ kernel: { conversationHistory: [] } });
    state.setModelId('grok-4.3');
    state.setProvider('xai');
    const params: LanguageModelV3CallOptions = {
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      tools: [
        {
          type: 'function',
          name: 'BigSchema',
          inputSchema: {
            type: 'object',
            description: 'x'.repeat(1_500_000),
          },
        },
      ],
    };
    const middleware = guard.create({ state });
    assert.ok(middleware.transformParams);
    await assert.rejects(
      async () => middleware.transformParams({ params, type: 'generate', model: fakeModel }),
      /Prompt too long/,
    );
  });

  it('the budget guard keeps a safety allowance on top of the counted prompt', async () => {
    const cm = createContextManagement({
      ...baseParams,
      modelName: 'grok-4.3',
      storage: fakeStorage() as never,
    });
    const guard = cm.modelMiddlewares.at(-1);
    assert.ok(guard instanceof ContextBudgetGuardMiddleware);
    const state = AgentState.createTurn({ kernel: { conversationHistory: [] } });
    state.setModelId('grok-4.3');
    state.setProvider('xai');
    const params: LanguageModelV3CallOptions = {
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(2_000_000) }] }],
    };
    const middleware = guard.create({ state });
    assert.ok(middleware.transformParams);
    await assert.rejects(
      async () => middleware.transformParams({ params, type: 'generate', model: fakeModel }),
      /plus [1-9]\d* safety allowance/,
    );
  });

  it('heuristic-only providers (grok) still yield the full middleware stack', () => {
    const cm = createContextManagement({
      compactionScope: 'main',
      ...baseParams,
      modelName: 'grok-4.3',
      storage: fakeStorage() as never,
      sessionKey: 's1',
    });
    assertChain(cm.modelMiddlewares);
  });
});

describe('logCacheObservation', () => {
  function captureLog(run: () => void): string {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: unknown) => {
      lines.push(String(line));
    };
    try {
      run();
    } finally {
      console.log = original;
    }
    return lines.join('\n');
  }

  const base = {
    stage: 'post-chain-counted' as const,
    responseId: 'r1',
    model: 'gpt-6-astra',
    provider: 'openai',
    requestDigest: 'd',
    promptBytes: 1,
    messageCount: 1,
    toolCount: 0,
    count: { tokens: 1234, estimator: 'x' },
  };

  it('carries both digests and the input size, never content', () => {
    const out = captureLog(() =>
      logCacheObservation({
        ...base,
        prefix: {
          commonDigest: 'abc',
          commonBytes: 3,
          projectBytes: 0,
          catalogDigest: 'def',
          catalogBytes: 3,
        },
      }),
    );
    assert.match(out, /\[AgentCache\] common=abc catalog=def input=1234/);
  });

  it('marks absent digests when the system message is not Common-marked', () => {
    const out = captureLog(() => logCacheObservation(base));
    assert.match(out, /common=none catalog=none input=1234/);
  });
});
