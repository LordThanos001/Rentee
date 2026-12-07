import type { ModelMessage, ToolResultOutput } from '@ai-sdk/provider-utils';
import { readMessageId } from './agent-state.ts';

function annotate(output: ToolResultOutput, note: string): ToolResultOutput {
  if (output.type === 'content') {
    return { ...output, value: [...output.value, { type: 'text', text: note }] };
  }
  if (output.type === 'text' || output.type === 'error-text') {
    return { ...output, value: `${output.value}\n\n${note}` };
  }
  if (output.type === 'error-json') {
    return { type: 'error-text', value: `${JSON.stringify(output.value)}\n\n${note}` };
  }
  if (output.type === 'execution-denied') {
    return { ...output, reason: `${output.reason ?? 'Execution denied.'}\n\n${note}` };
  }
  return {
    type: 'content',
    value: [
      { type: 'text', text: JSON.stringify(output.value) },
      { type: 'text', text: note },
    ],
  };
}

/** Invocation-owned notes on model views. Canonical results and error/media payloads stay intact. */
export class ToolResultAnnotations {
  readonly #seen = new Set<string>();
  readonly #notes = new Map<string, Map<number, string>>();
  #pending: string | undefined;

  get hasPending(): boolean {
    return this.#pending !== undefined;
  }

  project(messages: ModelMessage[], note?: string): ModelMessage[] | undefined {
    if (note !== undefined) this.#pending = note;
    const nativeCalls = new Map<string, boolean>();
    let target: { mid: string; index: number } | undefined;
    for (const message of messages) {
      if (message.role === 'assistant' && Array.isArray(message.content)) {
        for (const part of message.content)
          if (part.type === 'tool-call')
            nativeCalls.set(part.toolCallId, part.providerExecuted === true);
      }
      const mid = readMessageId(message);
      if (!mid || message.role !== 'tool') continue;
      if (!this.#seen.has(mid)) {
        for (const [index, part] of message.content.entries()) {
          if (
            part.type === 'tool-result' &&
            !nativeCalls.get(part.toolCallId) &&
            !['tool_search', 'SearchIntegrationTools'].includes(part.toolName) &&
            !(
              part.output.type === 'content' &&
              part.output.value.some((value) => value.type === 'custom')
            )
          ) {
            target = { mid, index };
          }
        }
      }
      this.#seen.add(mid);
    }
    if (this.#pending && target) {
      const notes = this.#notes.get(target.mid) ?? new Map<number, string>();
      notes.set(target.index, this.#pending);
      this.#notes.set(target.mid, notes);
      this.#pending = undefined;
    }
    let changed = false;
    const projected = messages.map((message) => {
      const mid = readMessageId(message);
      const notes = mid ? this.#notes.get(mid) : undefined;
      if (!notes || message.role !== 'tool') return message;
      changed = true;
      return {
        ...message,
        content: message.content.map((part, index) => {
          const text = notes.get(index);
          return part.type === 'tool-result' && text
            ? {
                ...part,
                output: annotate(part.output, text),
                providerOptions: {
                  ...part.providerOptions,
                  agentplace: { ...part.providerOptions?.agentplace, annotationType: 'host-note' },
                },
              }
            : part;
        }),
      };
    });
    return changed ? projected : undefined;
  }
}
