import type { Tracer } from '@opentelemetry/api';
import { createOtelLangfuseClient } from './otel-langfuse-client.ts';
import type { TraceOrchestrator, TraceRun } from './trace-orchestrator.ts';
import {
  LangfuseTraceOrchestrator,
  type LangfuseClient,
  type RunEndMetadataHook,
} from './langfuse-trace-orchestrator.ts';
import { getAgentLogger } from '../types/logger.ts';

let globalLangfuseOrchestrator: TraceOrchestrator | null = null;
const logger = getAgentLogger();

export function setLangfuseClient(
  client: LangfuseClient,
  getContext?: () => {
    userId?: string;
    agentId?: string;
    requestId?: string;
    environment?: string;
  } | null,
  options?: {
    onRunEndMetadata?: RunEndMetadataHook;
  },
): void {
  globalLangfuseOrchestrator = new LangfuseTraceOrchestrator({
    client,
    getContext,
    onRunEndMetadata: options?.onRunEndMetadata,
  });
  logger.info('[Langfuse] Trace orchestrator initialized');
}

export function getLangfuseTraceOrchestrator(): TraceOrchestrator | null {
  return globalLangfuseOrchestrator;
}

type OtelLangfuseOptions = {
  getContext?: Parameters<typeof setLangfuseClient>[1];
  onRunEndMetadata?: RunEndMetadataHook;
};

/** Flush completed turns in the background unless the host selects batched export. */
export function setOtelLangfuseTracer(
  tracer: Tracer,
  flush: () => Promise<void>,
  options: OtelLangfuseOptions & Pick<TraceRun, 'exportMode'> = {},
): () => Promise<void> {
  const ending = new Set<Promise<void>>();
  globalLangfuseOrchestrator = {
    startRun(params) {
      const client = createOtelLangfuseClient(tracer, flush);
      const run = new LangfuseTraceOrchestrator({
        client,
        getContext: options.getContext,
        onRunEndMetadata: options.onRunEndMetadata,
        flushOnStart: false,
      }).startRun(params);
      return {
        ...run,
        exportMode: options.exportMode,
        onRunEnd(params) {
          const task = run.onRunEnd(params);
          ending.add(task);
          void task.then(() => ending.delete(task));
        },
      };
    },
  };
  return async () => {
    while (ending.size > 0) await Promise.all(ending);
  };
}

type LangfuseTracerProvider = {
  getTracer(name: string): Tracer;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
};

/** Drain deferred trace callbacks before shutting down the provider that owns their spans. */
export function configureOtelLangfuseProvider(
  provider: LangfuseTracerProvider,
  tracerName: string,
  options?: OtelLangfuseOptions,
): Pick<LangfuseTracerProvider, 'forceFlush' | 'shutdown'> {
  const drainEndedSpans = setOtelLangfuseTracer(
    provider.getTracer(tracerName),
    () => provider.forceFlush(),
    { ...options, exportMode: 'batched' },
  );
  return {
    async forceFlush() {
      await drainEndedSpans();
      await provider.forceFlush();
    },
    async shutdown() {
      await drainEndedSpans();
      await provider.shutdown();
    },
  };
}
