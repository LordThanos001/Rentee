import type { LanguageModelUsage } from 'ai';
import type {
  TraceOrchestrator,
  TraceRun,
  TraceOrchestratorModelParams,
} from './trace-orchestrator.ts';
import { getCacheReadInputTokens, getCacheWriteInputTokens } from '../util/token-usage.ts';
import { isBinaryToolOutput } from '../runners/tool-loop-agent/tool-loop-agent.tool-output.ts';
import { getAgentLogger } from '../types/logger.ts';

type LangfuseTrace = {
  id: string;
  update?: (params: { output?: unknown; metadata?: Record<string, unknown> }) => void;
};

type LangfuseGeneration = {
  id: string;
  update?: (params: {
    output?: unknown;
    usage?: { input?: number; output?: number; total?: number };
    usageDetails?: Record<string, number>;
    endTime?: Date;
  }) => void;
};

type LangfuseSpan = {
  update?: (params: {
    output?: unknown;
    endTime?: Date;
    level?: 'ERROR';
    statusMessage?: string;
  }) => void;
};

export type LangfuseClient = {
  trace: (params: {
    id?: string;
    name?: string;
    input?: unknown;
    userId?: string;
    sessionId?: string;
    metadata?: Record<string, unknown>;
  }) => LangfuseTrace;
  generation: (params: {
    id?: string;
    traceId: string;
    name?: string;
    startTime?: Date;
    endTime?: Date;
    input?: unknown;
    output?: unknown;
    model?: string;
    modelParameters?: Record<string, string | number | boolean | string[]>;
    usage?: { input?: number; output?: number; total?: number };
    usageDetails?: Record<string, number>;
    metadata?: Record<string, unknown>;
    parentObservationId?: string;
  }) => LangfuseGeneration;
  span: (params: {
    id?: string;
    traceId: string;
    name?: string;
    startTime?: Date;
    endTime?: Date;
    input?: unknown;
    output?: unknown;
    metadata?: Record<string, unknown>;
    parentObservationId?: string;
  }) => LangfuseSpan;
  flushAsync?: () => Promise<void>;
};

export type RunEndMetadataHook = (params: {
  traceId: string;
  metadata: Record<string, unknown>;
}) => Record<string, unknown> | Promise<Record<string, unknown>>;

type LangfuseTraceOrchestratorParams = {
  client: LangfuseClient;
  getContext?: () => {
    userId?: string;
    agentId?: string;
    requestId?: string;
    environment?: string;
  } | null;
  /** Optional hook to transform run-end metadata before it's written to the trace.
   *  Can be async (e.g. to upload large payloads to external storage). */
  onRunEndMetadata?: RunEndMetadataHook;
  flushOnStart?: boolean;
};

/**
 * Replace large binary tool output with a lightweight summary so Langfuse
 * span.update() doesn't block the event loop serializing multi-MB payloads.
 */
const redactBinaryContent = (output: unknown): unknown => {
  if (!isBinaryToolOutput(output)) {
    return output;
  }
  if (output.type === 'image') {
    return {
      type: 'image',
      mediaType: output.image.mediaType,
      size: output.image.data.byteLength,
      redacted: true,
    };
  }
  if (output.type === 'images') {
    return {
      type: 'images',
      count: output.images.length,
      images: output.images.map((img) => ({
        mediaType: img.mediaType,
        filename: img.filename,
        size: img.data.byteLength,
      })),
      description: output.description,
      redacted: true,
    };
  }
  if (output.type === 'file') {
    return {
      type: 'file',
      mediaType: output.file.mediaType,
      filename: output.file.filename,
      size: output.file.data.byteLength,
      redacted: true,
    };
  }
  // Summarize parts without copying raw bytes
  return {
    type: 'multi-content',
    description: output.description,
    parts: output.parts.map((part) => {
      if (part.kind === 'text') {
        return { kind: 'text', length: part.text.length };
      }
      if (part.kind === 'image') {
        return {
          kind: 'image',
          mediaType: part.image.mediaType,
          filename: part.image.filename,
          size: part.image.data.byteLength,
        };
      }
      return {
        kind: 'file',
        mediaType: part.file.mediaType,
        filename: part.file.filename,
        size: part.file.data.byteLength,
      };
    }),
    redacted: true,
  };
};

const safeString = (value: unknown) => {
  if (value instanceof Error) {
    return value.message;
  }
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

const toModelParameters = (params?: TraceOrchestratorModelParams) => {
  if (!params) {
    return undefined;
  }
  const modelParameters: Record<string, string | number | boolean | string[]> = {};
  if (typeof params.temperature === 'number') {
    modelParameters.temperature = params.temperature;
  }
  if (typeof params.maxOutputTokens === 'number') {
    modelParameters.maxOutputTokens = params.maxOutputTokens;
  }
  if (params.providerOptions) {
    modelParameters.providerOptions = safeString(params.providerOptions);
  }
  return Object.keys(modelParameters).length > 0 ? modelParameters : undefined;
};

const toUsageBreakdown = (
  usage?: LanguageModelUsage,
): { usageSummary: Record<string, number>; usageDetails: Record<string, number> } => {
  const usageSummary: Record<string, number> = {};
  const usageDetails: Record<string, number> = {};
  if (!usage) {
    return { usageSummary, usageDetails };
  }

  const cacheReadTokens = getCacheReadInputTokens(usage);
  const cacheWriteTokens = getCacheWriteInputTokens(usage);

  if (typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)) {
    usageSummary.input = Math.max(0, usage.inputTokens - cacheReadTokens - cacheWriteTokens);
  }
  if (typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)) {
    usageSummary.output = usage.outputTokens;
  }
  if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) {
    usageSummary.total = usage.totalTokens;
  }

  if (cacheReadTokens > 0) {
    usageDetails.cache_read_input_tokens = cacheReadTokens;
  }
  if (cacheWriteTokens > 0) {
    usageDetails.cache_write_input_tokens = cacheWriteTokens;
  }

  const textTokens = usage.outputTokenDetails?.textTokens;
  if (typeof textTokens === 'number' && Number.isFinite(textTokens)) {
    usageDetails.output_tokens_text = textTokens;
  }

  const reasoningTokens = usage.outputTokenDetails?.reasoningTokens ?? usage.reasoningTokens;
  if (typeof reasoningTokens === 'number' && Number.isFinite(reasoningTokens)) {
    usageDetails.output_tokens_reasoning = reasoningTokens;
  }

  if (
    usageSummary.total === undefined &&
    typeof usageSummary.input === 'number' &&
    typeof usageSummary.output === 'number'
  ) {
    usageSummary.total = usageSummary.input + usageSummary.output;
  }

  return { usageSummary, usageDetails };
};

/**
 * Wraps a TraceRun so every handler fires in a setTimeout(0) callback.
 * The Langfuse SDK calls JSON.stringify synchronously on every enqueue,
 * which blocks the streaming event loop. This moves that work to the
 * next macrotask. flush() awaits all pending callbacks before sending.
 *
 * setTimeout(0) callbacks are FIFO, so handler ordering is preserved.
 */
const deferTraceRun = (run: TraceRun) => {
  const pending: Promise<void>[] = [];

  const wrap =
    <Args extends unknown[]>(fn: (...args: Args) => void | Promise<void>) =>
    (...args: Args): Promise<void> => {
      const task = new Promise<void>((resolve) => {
        setTimeout(async () => {
          try {
            await fn(...args);
          } catch {
            // Handler errors are logged internally via logFailure.
          }
          resolve();
        }, 0);
      });
      pending.push(task);
      return task;
    };

  const originalFlush = run.flush;

  return {
    traceId: run.traceId,
    onModelStepStart: wrap(run.onModelStepStart),
    onModelStepEnd: wrap(run.onModelStepEnd),
    onToolStart: wrap(run.onToolStart),
    onToolEnd: wrap(run.onToolEnd),
    onRunEnd: wrap(run.onRunEnd),
    flush: async () => {
      await Promise.all(pending);
      await originalFlush?.();
    },
  };
};

export class LangfuseTraceOrchestrator implements TraceOrchestrator {
  private client: LangfuseClient;
  private getContext?: LangfuseTraceOrchestratorParams['getContext'];
  private onRunEndMetadata?: RunEndMetadataHook;
  private logger = getAgentLogger();
  readonly #flushOnStart: boolean;

  private logFailure(phase: string, error: unknown, extra?: Record<string, unknown>) {
    this.logger.warn('[Langfuse] Trace orchestration failed', {
      phase,
      error: error instanceof Error ? error.message : String(error),
      ...extra,
    });
  }

  constructor(params: LangfuseTraceOrchestratorParams) {
    this.client = params.client;
    this.getContext = params.getContext;
    this.onRunEndMetadata = params.onRunEndMetadata;
    this.#flushOnStart = params.flushOnStart ?? true;
  }

  startRun(params: {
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
  }): Omit<TraceRun, 'onRunEnd'> & {
    onRunEnd: (...args: Parameters<TraceRun['onRunEnd']>) => Promise<void>;
  } {
    const context = this.getContext?.() ?? null;
    let trace: LangfuseTrace | null = null;
    try {
      trace = this.client.trace({
        name: params.traceName,
        input: params.input,
        userId: params.userId ?? context?.userId,
        sessionId: params.sessionId,
        metadata: {
          agentId: params.agentId ?? context?.agentId,
          requestId: params.requestId ?? context?.requestId,
          environment: context?.environment,
          provider: params.provider ?? undefined,
          model: params.model ?? undefined,
          modelParameters: toModelParameters(params.modelParameters),
          ...params.metadata,
        },
      });
      this.logger.info('[Langfuse] Trace created', {
        traceId: trace.id,
        traceName: params.traceName,
      });
      if (this.#flushOnStart && this.client.flushAsync) {
        this.client.flushAsync().catch((error) =>
          this.logger.warn('[Langfuse] Trace flush failed', {
            traceId: trace?.id,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    } catch (error) {
      this.logFailure('trace.create', error, { traceName: params.traceName });
      return {
        onModelStepStart: () => {},
        onModelStepEnd: () => {},
        onToolStart: () => {},
        onToolEnd: () => {},
        onRunEnd: async () => {},
      };
    }

    const traceId = trace.id;
    const generations = new Map<number, LangfuseGeneration>();
    const toolSpans = new Map<string, LangfuseSpan>();
    let activeGenerationId: string | undefined;

    return deferTraceRun({
      traceId,
      onModelStepStart: ({ stepIndex, input, model, provider, modelParameters }) => {
        try {
          const generation = this.client.generation({
            traceId,
            name: 'streamText',
            startTime: new Date(),
            input,
            model: model ?? undefined,
            modelParameters: toModelParameters(modelParameters),
            metadata: {
              operation: 'streamText',
              stepIndex,
              provider: provider ?? undefined,
            },
          });
          generations.set(stepIndex, generation);
          activeGenerationId = generation.id;
        } catch (error) {
          this.logFailure('generation.start', error, { traceId, stepIndex });
        }
      },
      onModelStepEnd: ({ stepIndex, output, usage }) => {
        const generation = generations.get(stepIndex);
        if (!generation) {
          return;
        }
        try {
          const { usageSummary, usageDetails } = toUsageBreakdown(usage);
          const usagePayload = Object.keys(usageSummary).length > 0 ? usageSummary : undefined;
          const usageDetailsPayload =
            Object.keys(usageDetails).length > 0 ? usageDetails : undefined;
          generation.update?.({
            output,
            usage: usagePayload,
            usageDetails: usageDetailsPayload,
            endTime: new Date(),
          });
          this.logger.info('[Langfuse] Generation completed', {
            traceId,
            generationId: generation.id,
            stepIndex,
          });
        } catch (error) {
          this.logFailure('generation.end', error, { traceId, stepIndex });
        }
      },
      onToolStart: ({ toolCallId, toolName, input }) => {
        try {
          const span = this.client.span({
            traceId,
            parentObservationId: activeGenerationId,
            name: toolName,
            startTime: new Date(),
            input,
            metadata: { toolCallId, operation: 'tool', toolName },
          });
          toolSpans.set(toolCallId, span);
          this.logger.info('[Langfuse] Tool span started', {
            traceId,
            toolCallId,
            toolName,
            parentObservationId: activeGenerationId,
          });
        } catch (error) {
          this.logFailure('tool.start', error, { traceId, toolCallId, toolName });
        }
      },
      onToolEnd: ({ toolCallId, output, error }) => {
        const span = toolSpans.get(toolCallId);
        if (!span) {
          return;
        }
        try {
          span.update?.({
            output: error ? safeString(error) : redactBinaryContent(output),
            endTime: new Date(),
            level: error ? 'ERROR' : undefined,
            statusMessage: error ? safeString(error) : undefined,
          });
        } catch (error) {
          this.logFailure('tool.end', error, { traceId, toolCallId });
        }
      },
      onRunEnd: async ({ status, output, error, conversationHistory }) => {
        const updateTrace = (metadata: Record<string, unknown>) => {
          trace.update?.({
            output: status === 'ok' ? output : undefined,
            metadata,
          });
        };

        try {
          const metadata: Record<string, unknown> = {
            status,
            error: error ? safeString(error) : undefined,
          };

          if (this.onRunEndMetadata) {
            const metadataWithHistory = { ...metadata, conversationHistory };
            try {
              updateTrace(await this.onRunEndMetadata({ traceId, metadata: metadataWithHistory }));
            } catch (hookError) {
              this.logFailure('onRunEndMetadata', hookError, { traceId, status });
              updateTrace(metadata);
            }
          } else {
            updateTrace(metadata);
          }
        } catch (updateError) {
          this.logFailure('trace.update', updateError, { traceId, status });
        }
      },
      flush: async () => {
        if (!this.client.flushAsync) {
          this.logger.warn('[Langfuse] Flush is unavailable', { traceId });
          return;
        }
        try {
          await this.client.flushAsync();
        } catch (error) {
          this.logger.warn('[Langfuse] Flush failed', {
            traceId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    });
  }
}
