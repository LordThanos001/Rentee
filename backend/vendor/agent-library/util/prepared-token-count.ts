import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FilePart,
  LanguageModelV3Message,
} from '@ai-sdk/provider';
import type { TokenEstimationResult } from './token-estimation.ts';

export type CountPurpose = 'trigger' | 'candidate' | 'final' | 'summary';
export type CountFailureReason =
  | 'missing-credentials'
  | 'unsupported-endpoint'
  | 'unsupported-model'
  | 'unsupported-part'
  | 'configuration-error'
  | 'heuristic-route'
  | 'timeout'
  | 'rate-limit'
  | 'authorization-failure'
  | 'provider-error'
  | 'invalid-response'
  | 'counting-budget-exhaustion';

type PreparationCommon = {
  readonly routeKey: string;
  readonly identity: string;
  readonly estimator: string;
  readonly fallback: () => Promise<TokenEstimationResult>;
};

export type CountPreparation = PreparationCommon &
  (
    | {
        readonly kind: 'api';
        readonly source: 'api' | 'api-surrogate';
        readonly cacheable: boolean;
        /** Optional safe transport metadata for prepare-only diagnostics; never payload or identity. */
        readonly diagnostics?: {
          readonly destination: string;
          readonly model: string;
          readonly beta?: string;
        };
        readonly execute: (signal: AbortSignal) => Promise<number>;
      }
    | { readonly kind: 'unavailable'; readonly reason: CountFailureReason }
  );

export type TokenCountObservation = {
  readonly kind: 'operation' | 'consumption';
  readonly purpose: CountPurpose;
  readonly requestDigest?: string;
  readonly countRoute?: string;
  readonly source?: 'api' | 'api-surrogate' | 'heuristic';
  readonly preparationMs?: number;
  readonly networkMs: number;
  readonly waitMs: number;
  /** Measured lookup interval on the process monotonic clock, anchored to its time origin. */
  readonly startedAtMs?: number;
  readonly completedAtMs?: number;
  readonly networkRequests: number;
  readonly reuse: 'none' | 'success' | 'inflight' | 'failure' | 'cooldown';
  readonly fallbackReason?: string;
  readonly outcome?: 'success' | 'fallback' | 'cancelled' | 'error';
  readonly errorStatus?: number;
  readonly errorType?: string;
  readonly requestId?: string;
  readonly responseId?: string;
  readonly stepIndex?: number;
  readonly model?: string;
  readonly provider?: string;
};

export type TokenCountExecution = {
  readonly purpose: CountPurpose;
  readonly onObservation?: (event: TokenCountObservation) => void;
};

/** An observer is informational and cannot alter the count outcome. */
export function observeTokenCount(
  execution: TokenCountExecution | undefined,
  event: TokenCountObservation,
): void {
  try {
    execution?.onObservation?.(event);
  } catch {
    // Observability cannot change counting behavior.
  }
}

/** Snapshot SDK count inputs without losing URL or binary media; cancellation stays with its owner. */
export function snapshotTokenCountOptions(
  options: LanguageModelV3CallOptions,
): LanguageModelV3CallOptions {
  const { prompt, abortSignal, ...settings } = options;
  return {
    ...structuredClone(settings),
    prompt: prompt.map(snapshotMessage),
    ...(abortSignal && { abortSignal }),
  };
}

function snapshotMessage(message: LanguageModelV3Message): LanguageModelV3Message {
  if (message.role === 'user') {
    return {
      ...structuredClone({ ...message, content: [] }),
      content: message.content.map((part) =>
        part.type === 'file' ? snapshotFile(part) : structuredClone(part),
      ),
    };
  }
  if (message.role === 'assistant') {
    return {
      ...structuredClone({ ...message, content: [] }),
      content: message.content.map((part) =>
        part.type === 'file' ? snapshotFile(part) : structuredClone(part),
      ),
    };
  }
  return structuredClone(message);
}

function snapshotFile(part: LanguageModelV3FilePart): LanguageModelV3FilePart {
  const { data, ...metadata } = part;
  return {
    ...structuredClone(metadata),
    data: data instanceof URL ? new URL(data.href) : structuredClone(data),
  };
}

/** Unversioned remote content cannot establish equivalence across logical count steps. */
export function hasMutableCountReferences(options: LanguageModelV3CallOptions): boolean {
  const openai = options.providerOptions?.openai;
  if (openai?.previousResponseId != null || openai?.conversation != null) {
    return true;
  }
  for (const message of options.prompt) {
    if (message.role === 'system') {
      continue;
    }
    for (const part of message.content) {
      if (
        part.type === 'file' &&
        (part.data instanceof URL ||
          (typeof part.data === 'string' && /^(https?:\/\/|file-)/i.test(part.data)))
      ) {
        return true;
      }
      if (
        part.type === 'reasoning' &&
        openai?.store !== false &&
        part.providerOptions?.openai?.itemId != null
      ) {
        return true;
      }
      if (
        part.type === 'tool-result' &&
        part.output.type === 'content' &&
        part.output.value.some((item) =>
          ['image-url', 'file-url', 'file-id', 'image-file-id'].includes(item.type),
        )
      ) {
        return true;
      }
    }
  }
  return false;
}
