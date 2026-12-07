import { logLangfuseExportErrors } from '../../vendor/agent-library/telemetry/otel-langfuse-client.ts';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { configureOtelLangfuseProvider } from '../bl/agent/agent-library.ts';

export function configureLangfuseTracing(baseUrl: string, accessKey: string) {
  const exporter = new OTLPTraceExporter({
    url: baseUrl + '/api/public/otel/v1/traces',
    headers: { 'x-access-key': accessKey },
    timeoutMillis: 5_000,
  });
  const provider = new BasicTracerProvider({
    spanProcessors: [
      new BatchSpanProcessor(logLangfuseExportErrors(exporter), { maxExportBatchSize: 15 }),
    ],
  });
  return configureOtelLangfuseProvider(provider, 'agentplace.runtime');
}
