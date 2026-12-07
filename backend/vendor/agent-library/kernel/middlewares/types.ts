import type { CompactionDecision } from '../../sessions/compaction-decision.ts';
import type { LanguageModelMiddleware } from 'ai';
import type AgentState from '../../core/agent-state';

export type KernelModelMiddlewareContext = {
  state: AgentState;
  abortSignal?: AbortSignal;
  /** Pause only the compaction summary phase; the returned resume is idempotent. */
  pauseFirstContentTimeout?: () => () => void;
  compactionHost?:
    | { kind: 'ephemeral' }
    | {
        kind: 'durable';
        sessionId: string;
        commitDecision: (decision: CompactionDecision, signal: AbortSignal) => Promise<void>;
        /**
         * Message IDs of the current run whose history record failed to save, resolved after
         * the run's queued history writes settle so a boundary choice never sees a pending write.
         */
        unsavedMessageIds: () => Promise<ReadonlySet<string>>;
      };
  setCompactionOccurred?: (value: boolean) => void;
};

export interface KernelModelMiddleware {
  create(
    ctx: KernelModelMiddlewareContext,
  ): LanguageModelMiddleware | LanguageModelMiddleware[] | null;
}
