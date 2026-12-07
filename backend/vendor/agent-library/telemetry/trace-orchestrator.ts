import type { LanguageModelUsage } from 'ai';
import { getAgentLogger } from '../types/logger.ts';

export type TraceOrchestratorModelParams = {
  temperature?: number;
  maxOutputTokens?: number;
  providerOptions?: Record<string, unknown>;
};

export type TraceRunStartParams = {
  traceName: string;
  input: unknown;
  userId?: string;
  agentId?: string;
  sessionId?: string;
  requestId?: string;
  metadata?: Record<string, unknown>;
  model?: string | null;
  provider?: string | null;
  modelParameters?: TraceOrchestratorModelParams;
};

export type TraceRun = {
  traceId?: string;
  onModelStepStart: (params: {
    stepIndex: number;
    input: unknown;
    model?: string | null;
    provider?: string | null;
    modelParameters?: TraceOrchestratorModelParams;
  }) => void;
  onModelStepEnd: (params: {
    stepIndex: number;
    output?: unknown;
    usage?: LanguageModelUsage;
  }) => void;
  onToolStart: (params: { toolCallId: string; toolName: string; input?: unknown }) => void;
  onToolEnd: (params: { toolCallId: string; output?: unknown; error?: unknown }) => void;
  onRunEnd: (params: {
    status: 'ok' | 'error' | 'aborted';
    output?: unknown;
    error?: unknown;
    conversationHistory?: unknown;
  }) => void;
  /** Batched exporters deliver ended spans independently of the run. */
  exportMode?: 'batched';
  /** Explicit delivery barrier for callers that require exported trace data. */
  flush?: () => Promise<void>;
};

/** End the trace and deliver custom adapter buffers without delaying the agent result. */
export async function finishTraceRun(
  run: TraceRun | undefined,
  params: Parameters<TraceRun['onRunEnd']>[0],
): Promise<void> {
  if (!run) return;
  try {
    await run.onRunEnd(params);
    if (run.exportMode !== 'batched') await run.flush?.();
  } catch (error) {
    getAgentLogger().warn('[Tracing] Run finalization failed', {
      traceId: run.traceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export type TraceOrchestrator = {
  startRun: (params: TraceRunStartParams) => TraceRun;
};
