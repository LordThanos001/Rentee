import assert from 'node:assert';
import { describe, it } from 'node:test';
import { InMemoryStateBackend, StateTree } from '../agent/agent-library.ts';
import type { ActiveSurfaceContext } from '../../types.ts';
import type { TurnChannel } from '../../ws/resolve-turn-channel.ts';
import {
  agentRunPresentationForChannel,
  type AgentRunPresentationCapability,
  DEFAULT_AGENT_RUN_PRESENTATION,
  SCREENLESS_AGENT_RUN_PRESENTATION,
  presentationRecoveryAllowed,
} from './agent-run-presentation.ts';
import { createTurnContextComposer } from './turn-context.ts';

/** The turn-context blocks a first turn of this capability carries, in order. */
async function contextBlocks(params: {
  capability: AgentRunPresentationCapability;
  channel: TurnChannel;
  activeSurface?: ActiveSurfaceContext;
}): Promise<string[]> {
  const tree = new StateTree(new InMemoryStateBackend());
  await tree.set('/sessions/session-1/uiState', { form: { email: 'a@b.c' } });
  const compose = createTurnContextComposer({
    ...params,
    stateTree: tree,
    sessionKey: 'session-1',
    memories: [],
    now: 0,
  });
  const text = await compose({ history: [], visibleFrom: 0 });
  return [...text.matchAll(/^<([a-z_]+)>$/gm)].map((match) => match[1] ?? '');
}

describe('AgentRun presentation capability', () => {
  it('recovers only typed browser-stage delivery', () => {
    assert.strictEqual(
      presentationRecoveryAllowed('omnibox', DEFAULT_AGENT_RUN_PRESENTATION),
      true,
    );
    assert.strictEqual(presentationRecoveryAllowed('screen', DEFAULT_AGENT_RUN_PRESENTATION), true);
    assert.strictEqual(presentationRecoveryAllowed('voice', DEFAULT_AGENT_RUN_PRESENTATION), false);
    assert.strictEqual(presentationRecoveryAllowed('http', DEFAULT_AGENT_RUN_PRESENTATION), false);
    assert.strictEqual(
      presentationRecoveryAllowed('omnibox', SCREENLESS_AGENT_RUN_PRESENTATION),
      false,
    );
  });

  it('derives conservative screen context without removing record-backed surfaces', () => {
    assert.deepStrictEqual(agentRunPresentationForChannel('http'), {
      screenContext: 'absent',
      uiEffects: 'allowed',
    });
    assert.deepStrictEqual(agentRunPresentationForChannel('voice'), {
      screenContext: 'live',
      uiEffects: 'allowed',
    });
    assert.deepStrictEqual(agentRunPresentationForChannel(undefined), {
      screenContext: 'absent',
      uiEffects: 'allowed',
    });
  });

  it('carries current UI context only for an attachment with a live screen', async () => {
    const live = await contextBlocks({
      capability: DEFAULT_AGENT_RUN_PRESENTATION,
      channel: 'voice',
    });
    const screenless = await contextBlocks({
      capability: SCREENLESS_AGENT_RUN_PRESENTATION,
      channel: 'voice',
    });

    assert.deepStrictEqual(live, ['turn_situation', 'ui_state'], 'UI state plus the situation');
    assert.deepStrictEqual(screenless, ['turn_situation'], 'channel situation only');
  });

  it('adds accepted surface context only to a live screen run', async () => {
    const activeSurface = {
      surfaceId: 'treatment-1',
      renderContract: 'RenderTreatment',
      sections: [{ component: 'TreatmentHero', props: { title: 'Wrinkle relaxers' } }],
    };
    const live = await contextBlocks({
      capability: DEFAULT_AGENT_RUN_PRESENTATION,
      channel: 'omnibox',
      activeSurface,
    });
    const screenless = await contextBlocks({
      capability: SCREENLESS_AGENT_RUN_PRESENTATION,
      channel: 'http',
      activeSurface,
    });

    assert.deepStrictEqual(live, ['turn_situation', 'active_surface', 'ui_state']);
    assert.deepStrictEqual(screenless, ['turn_situation']);
  });

  it('keeps screen context separate from permission to create surface effects', async () => {
    const rendererlessButSurfaceCapable = await contextBlocks({
      capability: { screenContext: 'absent', uiEffects: 'allowed' },
      channel: 'http',
    });

    assert.deepStrictEqual(rendererlessButSurfaceCapable, ['turn_situation']);
  });
});
