import type { BillingRecovery, LlmErrorCode } from '../types/errors.ts';
import type { AgentMode } from '../types/mode.ts';
import type { IToolRegistry } from '../tools/tool-registry.ts';
import type AgentState from '../core/agent-state.ts';
import type { AgentRunOutcome } from '../core/agent.service.ts';
import type { UiSink } from './ui-sink.ts';
import type { KernelPresenter } from './presenter.ts';
import type { AgentToolChoice } from '../core/interfaces.ts';
import type { ProviderOptions } from '@ai-sdk/provider-utils';

/**
 * One restricted model step before the accepted run is finalized.
 *
 * The optional fields default to the agent's own request: an absent `toolChoice` keeps the
 * agent's tool choice, an absent `providerOptions` sends the agent's model settings unchanged,
 * and an absent `stopAtToolNames` stops at every tool of `toolRegistry`.
 */
export interface TurnContinuation {
  toolRegistry: IToolRegistry;
  toolChoice?: AgentToolChoice;
  /** Merged over the agent's `modelSettings.providerOptions`, one provider namespace at a time. */
  providerOptions?: ProviderOptions;
  /** Tools that end the continuation step; a continuation that keeps a full catalog names its targets. */
  stopAtToolNames?: string[];
  feedback: string;
  timeoutMs: number;
  failure: Error;
}

export type TurnDecision =
  | { shouldStop: true; error?: Error }
  | { shouldStop: false; continuation?: TurnContinuation };

export type StopPolicy = (params: { agentMode: AgentMode; toolRegistry: IToolRegistry }) => {
  stopAtToolNames?: string[];
};

export type TurnPolicy = (params: {
  phase: 'turn-end';
  agentMode: AgentMode;
  state: AgentState;
  outcome: AgentRunOutcome;
  sink: UiSink;
  presenter: KernelPresenter;
}) => Promise<TurnDecision>;

export type RetryPolicy = (params: {
  error: unknown;
  state: AgentState;
  retries: number;
  maxRetries: number;
}) => {
  shouldRetry: boolean;
  delayMs: number;
  userMessage?: string;
  triggerTruncation?: boolean;
  errorCode?: LlmErrorCode;
  billingRecovery?: BillingRecovery;
  /**
   * False when the policy owns a separately bounded budget, or repeats a step the host withheld
   * before sending it. The retry still takes the normal retry path; only the kernel budget
   * increment is skipped. The `maxRetries` backstop cannot stop uncounted retries, so a
   * policy that returns `countsTowardBudget: false` must bound such retries itself.
   */
  countsTowardBudget?: boolean;
};
