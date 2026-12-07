import type { ModelMessage, ProviderOptions } from '@ai-sdk/provider-utils';
import { isJSONObject, type JSONObject } from '@ai-sdk/provider';
import { isDeepStrictEqual } from 'node:util';
import { readMessageId } from '../core/agent-state.ts';
import {
  ToolLoopAgent,
  NoOutputGeneratedError,
  Output,
  hasToolCall,
  stepCountIs,
  type StopCondition,
  type StreamTextTransform,
  type TextStreamPart,
  type ToolSet,
  type SystemModelMessage,
  type LanguageModelUsage,
  type TelemetryIntegration,
} from 'ai';
import type {
  AgentRunner,
  AgentStopReason,
  AgentRunnerHandle,
  AgentRunnerRunOptions,
  AgentStreamEvent,
  FinishReason,
} from './agent-runner.ts';
import { EmptyModelResponseError } from '../types/errors.ts';
import { generateShortId } from '../types/id.ts';
import { logAgentError } from '../util/log-agent-error.ts';
import { buildToolSet } from './tool-loop-agent/tool-loop-agent.tools.ts';

const refusedToolMessage =
  'The provider blocked generation before this tool could execute. The tool was not executed.';

/** Match the SDK's per-step deep merge, including omitted values and array replacement. */
function mergeStepProviderOptions(
  base: ProviderOptions | undefined,
  overrides: ProviderOptions | undefined,
): ProviderOptions | undefined {
  if (!base) return overrides;
  if (!overrides) return base;
  const merge = (original: JSONObject, updates: JSONObject): JSONObject => {
    const merged = { ...original };
    for (const [key, value] of Object.entries(updates)) {
      if (value === undefined || ['__proto__', 'constructor', 'prototype'].includes(key)) continue;
      const previous = original[key];
      merged[key] = isJSONObject(previous) && isJSONObject(value) ? merge(previous, value) : value;
    }
    return merged;
  };
  const merged = { ...base };
  for (const [provider, values] of Object.entries(overrides)) {
    if (['__proto__', 'constructor', 'prototype'].includes(provider)) continue;
    merged[provider] = merge(base[provider] ?? {}, values);
  }
  return merged;
}

/** Optional host diagnostics. Observers never read, transform or cancel the model stream. */
export interface RunnerObservation {
  telemetry: TelemetryIntegration;
  onStreamPart(part: unknown): void;
  onEnd(result: { aborted: boolean; error?: unknown }): void;
}

export class ToolLoopAgentRunner implements AgentRunner {
  readonly #observe?: () => RunnerObservation | undefined;

  constructor(options: { observe?: () => RunnerObservation | undefined } = {}) {
    this.#observe = options.observe;
  }

  async runStream(options: AgentRunnerRunOptions): Promise<AgentRunnerHandle> {
    let observation: RunnerObservation | undefined;
    try {
      observation = this.#observe?.();
    } catch {
      // Host diagnostics must not prevent a run from starting.
    }
    const observe = (notify: (observer: RunnerObservation) => void) => {
      try {
        if (observation) {
          notify(observation);
        }
      } catch {
        // Observation failures cannot change delivery or completion.
      }
    };
    const tools = buildToolSet(options);
    const fired = new Set<AgentStopReason>();
    const track =
      (reason: AgentStopReason, predicate: StopCondition<ToolSet>): StopCondition<ToolSet> =>
      async (step) => {
        const stopped = await predicate(step);
        if (stopped) {
          fired.add(reason);
        }
        return stopped;
      };
    let customStops: StopCondition<ToolSet>[] = [];
    if (Array.isArray(options.stopWhen)) {
      customStops = options.stopWhen;
    } else if (options.stopWhen) {
      customStops = [options.stopWhen];
    }
    const stopWhen: StopCondition<ToolSet>[] = [
      ({ steps }) => {
        const reason = steps.at(-1)?.finishReason;
        return reason === 'length' || reason === 'error';
      },
      ({ steps }) => steps.filter((step) => step.finishReason === 'content-filter').length > 1,
      ...(options.stopAtToolNames ?? []).map((name) => track('blocking-tool', hasToolCall(name))),
      track('blocking-tool', () => options.appState.hasPendingToolCalls()),
      ...customStops.map((predicate) => track('stop-condition', predicate)),
      track('max-steps', stepCountIs(options.maxSteps)),
    ];

    const createOutput = (schema: any) => Output.object({ schema });
    const output = options.structuredOutputSchema
      ? createOutput(options.structuredOutputSchema)
      : undefined;

    const systemInstructions: SystemModelMessage[] = [];
    for (const message of options.messages) {
      if (message.role !== 'system') break;
      systemInstructions.push(message);
    }
    const hasSystemInstructions = systemInstructions.length > 0;
    const messagesForStream = options.messages.slice(systemInstructions.length);

    let resolveOnFinish: () => void;
    const onFinishPromise = new Promise<void>((resolve) => {
      resolveOnFinish = resolve;
    });
    let canonicalResponses: ModelMessage[] = [];
    const agent = new ToolLoopAgent({
      model: options.model,
      ...(observation ? { experimental_telemetry: { integrations: observation.telemetry } } : {}),
      ...(hasSystemInstructions ? { instructions: systemInstructions } : {}),
      tools,
      toolChoice: options.toolChoice,
      stopWhen,
      output,
      onStepFinish: ({ response }) => {
        const messages = response.messages;
        if (messages.length > 0) {
          options.onStepMessages?.(messages);
          canonicalResponses = messages;
        }
      },
      onFinish: ({ usage }) => {
        if (usage) {
          options.appState.setLastUsage?.(usage);
        }
        resolveOnFinish();
      },
      prepareCall: ({ ...settings }) => ({
        ...settings,
        temperature: options.modelSettings?.temperature,
        maxRetries: options.modelSettings?.maxRetries,
        maxOutputTokens: options.modelSettings?.maxOutputTokens,
        providerOptions: options.modelSettings?.providerOptions,
      }),
      prepareStep: async ({ messages, stepNumber, steps }) => {
        options.appState.beginTokenCountStep();
        // The SDK materializes response.messages and the next prompt separately.
        // Transfer identity only over an exactly matching ordered response tail.
        const start = messages.length - canonicalResponses.length;
        const sameTail =
          start >= 0 &&
          canonicalResponses.every((source, index) => {
            const target = messages[start + index];
            return target.role === source.role && isDeepStrictEqual(target.content, source.content);
          });
        if (sameTail) {
          for (const [index, source] of canonicalResponses.entries()) {
            const mid = readMessageId(source);
            const target = messages[start + index];
            if (mid) {
              target.providerOptions = {
                ...target.providerOptions,
                agentplace: { ...target.providerOptions?.agentplace, mid },
              };
            }
          }
        }
        const result = await options.prepareStep?.({ stepNumber, messages, steps });
        const stepModel = result?.model ?? options.model;
        const stepProviderOptions = mergeStepProviderOptions(
          options.modelSettings?.providerOptions,
          result?.providerOptions,
        );
        options.appState.setModelId(stepModel.modelId);
        options.appState.setProvider(stepModel.provider);
        const presentation = options.prepareTools?.(stepModel, stepProviderOptions);
        if (!presentation) return result;
        const prepared = buildToolSet({
          ...options,
          ...presentation,
          model: stepModel,
          aiSdkTools: undefined,
        });
        // The SDK holds this tool-set object for parsing/execution. Only the serialized step boundary
        // changes it; each runner owns its object, including when parallel children choose other models.
        for (const name of Object.keys(tools)) delete tools[name];
        Object.assign(tools, prepared);
        return {
          ...result,
          activeTools: Object.keys(tools),
          messages: presentation.projectMessages(result?.messages ?? messages),
        };
      },
    });

    options.appState?.setRunnerState(agent as unknown);

    const res = await agent
      .stream({
        messages: messagesForStream,
        abortSignal: options.abortSignal,
        experimental_transform: this.#explainRefusedTools(tools),
      })
      .catch((error) => {
        observe((observer) => observer.onEnd({ aborted: options.abortSignal.aborted, error }));
        throw error;
      });

    let firstStreamError: unknown | null = null;

    let resolveDone!: (value: { structuredOutput?: unknown }) => void;
    const donePromise = new Promise<{ structuredOutput?: unknown }>((resolve) => {
      resolveDone = resolve;
    });

    let stepCount = 0;
    let lastFinishReason: FinishReason | undefined;
    let lastRawFinishReason: string | undefined;
    let stepInFlight = false;
    let stepPrefix = generateShortId(8);
    let partSeq = 0;
    const makeMessageId = (partId: string) => `${stepPrefix}:${partId}`;
    let didCallOnEnd = false;

    // State for merging consecutive text/reasoning content parts within a step.
    // The AI SDK may split a single logical text response into multiple content
    // parts with different IDs. We merge them only when text-end is immediately
    // followed by text-start (same for reasoning).
    let currentTextMessageId: string | null = null;
    let currentReasoningMessageId: string | null = null;
    let lastBoundaryType: string | null = null;
    // A merged reasoning part starts a new paragraph; reasoning summaries arrive in
    // several parts, each opening with its own heading.
    let reasoningPartBreak = false;
    let reasoningHasText = false;

    // Guard with .catch() so a rejected `res.text` / `res.output` never
    // becomes an unhandled rejection when `onFinish` doesn't fire.
    const outputPromise = Promise.resolve(res)
      .then(async (finalResult: unknown) => {
        if (options.structuredOutputSchema && finalResult && 'output' in (finalResult as object)) {
          const structuredOutput = await Promise.resolve(
            (finalResult as { output?: unknown }).output,
          );
          return { structuredOutput, textOutput: undefined };
        }

        if (finalResult && 'text' in (finalResult as object)) {
          const textOutput = await Promise.resolve(
            (finalResult as { text?: PromiseLike<string> }).text,
          );
          return { structuredOutput: undefined, textOutput };
        }

        return { structuredOutput: undefined, textOutput: undefined };
      })
      .catch(() => {
        // Stream error already captured via firstStreamError; swallow here
        // to prevent unhandled rejection when onFinish never fires.
        return { structuredOutput: undefined, textOutput: undefined };
      });

    const events = (async function* (): AsyncIterable<AgentStreamEvent> {
      try {
        const streamParts: AsyncIterable<unknown> =
          'fullStream' in (res as object) &&
          (res as { fullStream?: AsyncIterable<unknown> }).fullStream
            ? (res as { fullStream: AsyncIterable<unknown> }).fullStream
            : (res as { textStream: AsyncIterable<string> }).textStream;

        for await (const part of streamParts) {
          observe((observer) => observer.onStreamPart(part));
          if (typeof part === 'string') {
            yield { type: 'text-delta', messageId: makeMessageId('text'), textDelta: part };
            continue;
          }

          const typedPart = part as { type: string; [key: string]: unknown };

          if (typedPart.type === 'start-step') {
            stepCount += 1;
            stepInFlight = true;
            stepPrefix = generateShortId(8);
            partSeq = 0;
            currentTextMessageId = null;
            currentReasoningMessageId = null;
            lastBoundaryType = null;
            reasoningPartBreak = false;
            reasoningHasText = false;
            yield { type: 'model-step-start', stepIndex: stepCount };
            continue;
          }

          if (typedPart.type === 'finish-step') {
            const usage = typedPart.usage as LanguageModelUsage | undefined;
            const finishReason = typedPart.finishReason as FinishReason | undefined;
            // Provider-specific metadata (Anthropic `server_tool_use`,
            // Vertex `groundingMetadata`, Bedrock-Nova grounding counts,
            // reasoning token splits, etc.) lives here — AI SDK normalises
            // `usage` to a token-only shape and routes everything else to
            // `providerMetadata`. Billing capture needs both.
            const providerMetadata = typedPart.providerMetadata as
              | Record<string, Record<string, unknown>>
              | undefined;
            lastFinishReason = finishReason;
            lastRawFinishReason =
              typeof typedPart.rawFinishReason === 'string' ? typedPart.rawFinishReason : undefined;
            stepInFlight = false;
            if (usage) {
              options.appState.setLastUsage?.(usage);
            }
            yield {
              type: 'model-step-end',
              stepIndex: stepCount,
              usage,
              finishReason,
              ...(lastRawFinishReason !== undefined
                ? { rawFinishReason: lastRawFinishReason }
                : {}),
              ...(providerMetadata && { providerMetadata }),
            };
            continue;
          }

          if (typedPart.type === 'error') {
            firstStreamError = NoOutputGeneratedError.isInstance(typedPart.error)
              ? new EmptyModelResponseError()
              : typedPart.error;
            // Stream-error mid-step — emit a synthetic `model-step-end`
            // first so capture sites see the step ended. Some provider
            // clients attach a partial `usage` to the error event itself
            // (Anthropic does for tool-using turns that died mid-stream);
            // we read it best-effort. Without this synthetic event the
            // in-flight step's prompt-token charge is silently dropped —
            // user incurred the cost, no row written.
            if (stepInFlight) {
              const partialUsage = (typedPart.usage as LanguageModelUsage | undefined) ?? undefined;
              const partialMetadata = typedPart.providerMetadata as
                | Record<string, Record<string, unknown>>
                | undefined;
              stepInFlight = false;
              yield {
                type: 'model-step-end',
                stepIndex: stepCount,
                usage: partialUsage,
                finishReason: 'error',
                ...(partialMetadata && { providerMetadata: partialMetadata }),
              };
            }
            yield { type: 'stream-error', error: firstStreamError };
            yield {
              type: 'finish',
              finishReason: lastFinishReason,
              ...(lastRawFinishReason !== undefined
                ? { rawFinishReason: lastRawFinishReason }
                : {}),
            };
            return;
          }

          if (typedPart.type === 'text-start') {
            if (lastBoundaryType === 'text-end' && currentTextMessageId) {
              // Consecutive text parts (text-end → text-start) — reuse messageId to merge
            } else {
              currentTextMessageId = `${stepPrefix}:t${partSeq++}`;
            }
            lastBoundaryType = 'text-start';
            continue;
          }

          if (typedPart.type === 'text-end') {
            lastBoundaryType = 'text-end';
            continue;
          }

          if (typedPart.type === 'reasoning-start') {
            if (lastBoundaryType === 'reasoning-end' && currentReasoningMessageId) {
              // Consecutive reasoning parts (reasoning-end → reasoning-start) — reuse messageId
              reasoningPartBreak = reasoningHasText;
            } else {
              currentReasoningMessageId = `${stepPrefix}:r${partSeq++}`;
              reasoningPartBreak = false;
              reasoningHasText = false;
            }
            lastBoundaryType = 'reasoning-start';
            continue;
          }

          if (typedPart.type === 'reasoning-end') {
            lastBoundaryType = 'reasoning-end';
            continue;
          }

          if (typedPart.type === 'text-delta') {
            yield {
              type: 'text-delta',
              messageId: currentTextMessageId ?? makeMessageId(typedPart.id as string),
              textDelta: String(typedPart.text ?? ''),
            };
            continue;
          }

          if (typedPart.type === 'reasoning-delta') {
            const text = String(typedPart.text ?? '');
            const textDelta = reasoningPartBreak && text ? `\n\n${text}` : text;
            if (text) {
              reasoningPartBreak = false;
              reasoningHasText = true;
            }
            yield {
              type: 'reasoning-delta',
              messageId: currentReasoningMessageId ?? makeMessageId(typedPart.id as string),
              textDelta,
            };
            continue;
          }

          if (typedPart.type === 'tool-input-start') {
            lastBoundaryType = null;
            yield {
              type: 'tool-input-start',
              toolCallId: String(typedPart.id ?? ''),
              toolName: String(typedPart.toolName ?? ''),
            };
            continue;
          }

          if (typedPart.type === 'tool-input-delta') {
            yield {
              type: 'tool-input-delta',
              toolCallId: String(typedPart.id ?? ''),
              delta: String(typedPart.delta ?? ''),
            };
            continue;
          }

          if (typedPart.type === 'tool-input-end') {
            yield { type: 'tool-input-end', toolCallId: String(typedPart.id ?? '') };
            continue;
          }

          if (typedPart.type === 'tool-call') {
            yield {
              type: 'tool-call',
              toolCallId: String(typedPart.toolCallId ?? ''),
              toolName: String(typedPart.toolName ?? ''),
              input: typedPart.input,
            };
            continue;
          }

          if (typedPart.type === 'tool-result') {
            yield {
              type: 'tool-result',
              toolCallId: String(typedPart.toolCallId ?? ''),
              toolName: String(typedPart.toolName ?? ''),
              output: typedPart.output,
            };
            continue;
          }

          if (typedPart.type === 'tool-error') {
            yield {
              type: 'tool-error',
              toolCallId: String(typedPart.toolCallId ?? ''),
              toolName: String(typedPart.toolName ?? ''),
              error: typedPart.error,
            };
            continue;
          }

          if (typedPart.type === 'source') {
            // AI SDK normalises provider grounding (Vertex `googleSearch`,
            // OpenAI URL annotations, etc.) onto `source` parts. Forward
            // them so downstream UI can render citations.
            const sourceType = typedPart.sourceType === 'document' ? 'document' : 'url';
            yield {
              type: 'source',
              sourceId: String(typedPart.id ?? ''),
              sourceType,
              url: typeof typedPart.url === 'string' ? typedPart.url : undefined,
              title: typeof typedPart.title === 'string' ? typedPart.title : undefined,
            };
            continue;
          }

          if (typedPart.type === 'finish') {
            if (!didCallOnEnd) {
              didCallOnEnd = true;
              options.onEnd?.();
            }
            let stopReason: AgentStopReason | undefined;
            if (fired.has('blocking-tool')) {
              stopReason = 'blocking-tool';
            } else if (fired.has('stop-condition')) {
              stopReason = 'stop-condition';
            } else if (lastFinishReason === 'tool-calls' && fired.has('max-steps')) {
              stopReason = 'max-steps';
            }
            yield {
              type: 'finish',
              stopReason,
              finishReason: lastFinishReason,
              ...(lastRawFinishReason !== undefined
                ? { rawFinishReason: lastRawFinishReason }
                : {}),
            };
          }
        }
      } catch (error) {
        logAgentError('[ToolLoopAgentRunner] Stream error', error);
        firstStreamError ??= NoOutputGeneratedError.isInstance(error)
          ? new EmptyModelResponseError()
          : error;
        // Iterator-thrown error mid-step (e.g. `TypeError: terminated` from a
        // dropped socket). Mirror the path-A shape at line 197-223: emit a
        // synthetic `model-step-end` so capture sites see the step ended.
        // Without this, the in-flight step's prompt-token charge is silently
        // dropped — user incurred the cost, no row written. `usage` is
        // undefined because the SDK never delivered a finish-step part.
        if (stepInFlight) {
          stepInFlight = false;
          yield {
            type: 'model-step-end',
            stepIndex: stepCount,
            usage: undefined,
            finishReason: 'error',
          };
        }
        yield { type: 'stream-error', error: firstStreamError };
        yield {
          type: 'finish',
          finishReason: lastFinishReason,
          ...(lastRawFinishReason !== undefined ? { rawFinishReason: lastRawFinishReason } : {}),
        };
      } finally {
        observe((observer) =>
          observer.onEnd({ aborted: options.abortSignal.aborted, error: firstStreamError }),
        );
        if (!didCallOnEnd) {
          didCallOnEnd = true;
          options.onEnd?.();
        }
        // Fallback: settle donePromise so `done` never hangs.
        // stopReason/finishReason now flow through the finish event,
        // so this only needs to carry structuredOutput (if available).
        resolveDone({ structuredOutput: undefined });
      }
    })();

    void onFinishPromise
      .then(() => outputPromise)
      .then(({ structuredOutput }) => {
        resolveDone({ structuredOutput });
      })
      .catch(() => {
        // If onFinish chain fails, resolve with empty — error already in stream-error event.
        resolveDone({ structuredOutput: undefined });
      });

    return { events, done: donePromise };
  }

  #explainRefusedTools(tools: ToolSet): StreamTextTransform<ToolSet> {
    return () => {
      type Part = TextStreamPart<ToolSet>;
      type Call = Extract<Part, { type: 'tool-call' }>;
      type ToolError = Extract<Part, { type: 'tool-error' }>;
      const calls: Array<{ call: Call; error?: ToolError; settled: boolean }> = [];
      return new TransformStream<Part, Part>({
        transform(part, controller) {
          if (part.type === 'tool-call' && !part.providerExecuted) {
            calls.push({ call: part, settled: false });
          }
          if (part.type === 'tool-result' || part.type === 'tool-error') {
            const pending = calls.find(
              ({ call, settled, error }) =>
                call.toolCallId === part.toolCallId && !settled && !error,
            );
            if (pending) {
              if (part.type === 'tool-error' && pending.call.invalid) {
                // Wait for the finish reason before exposing a potentially unbounded parser error.
                pending.error = part;
                return;
              }
              pending.settled = true;
            }
          }
          if (part.type === 'finish-step') {
            for (const { call, error, settled } of calls) {
              if (settled) continue;
              const limited = part.finishReason === 'length';
              const refused = part.finishReason === 'content-filter';
              // AI SDK 6.0.285 queues local execution until finish and withholds it on length/refusal.
              // A tool without execute, or a provider-executed call, has no such local guarantee.
              if ((limited || refused) && (call.invalid || tools[call.toolName]?.execute)) {
                controller.enqueue({
                  ...error,
                  type: 'tool-error',
                  toolCallId: call.toolCallId,
                  toolName: call.toolName,
                  input: call.input,
                  dynamic: true,
                  error: new Error(
                    refused
                      ? refusedToolMessage
                      : 'Generation ended at a limit. This call was not executed. Submit a complete replacement if still needed; do not send a JSON suffix.',
                  ),
                  ...(limited
                    ? {
                        providerMetadata: {
                          ...error?.providerMetadata,
                          agentplace: {
                            ...error?.providerMetadata?.agentplace,
                            generationLimited: true,
                            execution: 'not-started',
                          },
                        },
                      }
                    : {}),
                });
              } else if (error) {
                controller.enqueue(error);
              }
            }
            calls.length = 0;
          }
          controller.enqueue(part);
        },
        flush(controller) {
          for (const { error } of calls) if (error) controller.enqueue(error);
        },
      });
    };
  }
}
