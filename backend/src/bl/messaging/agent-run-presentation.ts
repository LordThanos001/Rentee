import { channelHasLiveScreen, type TurnChannel } from '../../ws/resolve-turn-channel.ts';
import type { StopCondition, ToolSet } from 'ai';
import type { IToolRegistry } from '../agent/agent-library.ts';
import { isRecord } from '../../util/type-guards.ts';
import { presentationRecoveryTools } from './presentation-delivery-recovery.ts';

/**
 * Trusted per-run presentation authority. Screen context and UI effects are
 * separate because renderer-less channels may still intentionally emit a
 * markdown-backed surface, while a phone call must do neither.
 */
export interface AgentRunPresentationCapability {
  screenContext: 'live' | 'absent';
  uiEffects: 'allowed' | 'forbidden';
  /** Public output is already forwarded to the attached continuous voice session. */
  voiceOutput?: 'streamed';
}

export const DEFAULT_AGENT_RUN_PRESENTATION: AgentRunPresentationCapability = {
  screenContext: 'live',
  uiEffects: 'allowed',
};

export const SCREENLESS_AGENT_RUN_PRESENTATION: AgentRunPresentationCapability = {
  screenContext: 'absent',
  uiEffects: 'forbidden',
};

/** Conservative default for non-WS run drivers; surface output remains a
 * valid record projection even when no live renderer is attached. */
export function agentRunPresentationForChannel(
  channel: TurnChannel | undefined,
): AgentRunPresentationCapability {
  return {
    screenContext: channelHasLiveScreen(channel) ? 'live' : 'absent',
    uiEffects: 'allowed',
  };
}

/** Typed browser-stage turns need a visible Surface; spoken and headless turns already deliver text. */
export function presentationRecoveryAllowed(
  channel: TurnChannel | undefined,
  capability: AgentRunPresentationCapability,
): boolean {
  return (
    capability.screenContext === 'live' &&
    capability.uiEffects === 'allowed' &&
    (channel === 'omnibox' || channel === 'screen')
  );
}

export function presentationCompletionAllowed(
  channel: TurnChannel | undefined,
  capability: AgentRunPresentationCapability,
  voiceActive: boolean,
): boolean {
  return (
    capability.screenContext === 'live' &&
    capability.uiEffects === 'allowed' &&
    (channel === 'omnibox' || channel === 'screen') &&
    !voiceActive
  );
}

/** A successful final Render replaces the model's closing text response. */
export function createPresentationStopCondition(registry: IToolRegistry): StopCondition<ToolSet> {
  const renderNames = new Set(presentationRecoveryTools(registry).map((tool) => tool.getName()));
  return ({ steps }) => {
    const step = steps.at(-1);
    return (
      step?.finishReason === 'tool-calls' &&
      step.toolResults.some(
        (result) =>
          renderNames.has(result.toolName) &&
          isRecord(result.input) &&
          result.input.finishTurn === true,
      )
    );
  };
}
