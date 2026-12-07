import { ROOT_CONTEXT, trace, type Attributes, type Span, type Tracer } from '@opentelemetry/api';
import { getAgentLogger } from '../types/logger.ts';
import type { LangfuseClient } from './langfuse-trace-orchestrator.ts';

type ExportResult = { code: number; error?: Error };

type TraceExporter<Spans, Result extends ExportResult> = {
  export(spans: Spans, done: (result: Result) => void): void;
  shutdown(): Promise<void>;
  forceFlush(): Promise<void>;
};

/** Report failures from background batches through the host logger. */
export function logLangfuseExportErrors<Spans, Result extends ExportResult>(
  exporter: TraceExporter<Spans, Result>,
): TraceExporter<Spans, Result> {
  return {
    export(spans, done) {
      exporter.export(spans, (result) => {
        if (result.code !== 0) {
          getAgentLogger().warn('[Langfuse] Trace export failed', {
            error: result.error?.message ?? 'Unknown export error',
          });
        }
        done(result);
      });
    },
    shutdown: () => exporter.shutdown(),
    forceFlush: () => exporter.forceFlush(),
  };
}

function serialize(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify('[unserializable]');
  }
}

function metadataAttributes(
  prefix: 'trace' | 'observation',
  metadata: Record<string, unknown> = {},
): Attributes {
  return Object.fromEntries(
    Object.entries(metadata).map(([key, value]) => [
      'langfuse.' + prefix + '.metadata.' + key,
      typeof value === 'string' ? value : serialize(value),
    ]),
  );
}

/** Adapts the lifecycle callbacks for a single run to completed OpenTelemetry spans. */
export function createOtelLangfuseClient(
  tracer: Tracer,
  flush: () => Promise<void>,
): LangfuseClient {
  let root: Span | undefined;
  let traceAttributes: Attributes = {};
  const spans = new Map<string, Span>();
  const unfinished = new Set<Span>();

  function startChild(
    type: 'span' | 'generation',
    options: Parameters<LangfuseClient['span']>[0],
    attributes: Attributes = {},
  ): Span {
    const parent = spans.get(options.parentObservationId ?? '') ?? root;
    const span = tracer.startSpan(
      options.name ?? type,
      {
        startTime: options.startTime,
        attributes: {
          ...traceAttributes,
          ...metadataAttributes('observation', options.metadata),
          ...attributes,
          'langfuse.observation.type': type,
          'langfuse.observation.input': serialize(options.input),
        },
      },
      parent ? trace.setSpan(ROOT_CONTEXT, parent) : ROOT_CONTEXT,
    );
    spans.set(span.spanContext().spanId, span);
    unfinished.add(span);
    return span;
  }

  function end(span: Span, time?: Date): void {
    if (unfinished.delete(span)) span.end(time);
  }

  return {
    trace(options) {
      const name = options.name ?? 'Agent';
      traceAttributes = {
        ...metadataAttributes('trace', options.metadata),
        'langfuse.trace.name': name,
        'langfuse.user.id': options.userId,
        'langfuse.session.id': options.sessionId,
      };
      const environment = options.metadata?.environment;
      if (typeof environment === 'string') traceAttributes['langfuse.environment'] = environment;

      const span = tracer.startSpan(
        name,
        {
          attributes: {
            ...traceAttributes,
            'langfuse.observation.type': 'agent',
            'langfuse.observation.input': serialize(options.input),
          },
        },
        ROOT_CONTEXT,
      );
      root = span;
      return {
        id: span.spanContext().traceId,
        update({ output, metadata }) {
          span.setAttributes({
            ...metadataAttributes('trace', metadata),
            'langfuse.observation.output': serialize(output),
          });
          for (const child of unfinished) {
            child.setAttribute('langfuse.observation.level', 'WARNING');
            end(child);
          }
          span.end();
        },
      };
    },
    generation(options) {
      const span = startChild('generation', options, {
        'langfuse.observation.model.name': options.model,
        'langfuse.observation.model.parameters': serialize(options.modelParameters),
      });
      const complete: NonNullable<ReturnType<LangfuseClient['generation']>['update']> = ({
        endTime,
        output,
        usage,
        usageDetails,
      }) => {
        span.setAttributes({
          'langfuse.observation.output': serialize(output),
          'langfuse.observation.usage_details':
            usage || usageDetails ? serialize({ ...usage, ...usageDetails }) : undefined,
        });
        end(span, endTime);
      };
      if (options.endTime) complete(options);
      return {
        id: span.spanContext().spanId,
        update: complete,
      };
    },
    span(options) {
      // Keep the observation type used by existing tool-output queries.
      const span = startChild('span', options);
      return {
        update({ output, endTime, level, statusMessage }) {
          span.setAttributes({
            'langfuse.observation.output': serialize(output),
            'langfuse.observation.level': level,
            'langfuse.observation.status_message': statusMessage,
          });
          end(span, endTime);
        },
      };
    },
    flushAsync: flush,
  };
}
