import type { LanguageModelMiddleware } from 'ai';
import type { LanguageModelV3Message } from '@ai-sdk/provider';
import type {
  KernelModelMiddleware,
  KernelModelMiddlewareContext,
} from '../../kernel/middlewares/types.ts';
import type { StateBackend } from '../../state/types.ts';
import { abortable } from '../../util/abortable.ts';
import { VoiceTranscriptContextReader } from './voice-transcript-context.ts';
export { VOICE_TRANSCRIPT_CONTEXT_LIMITS } from './voice-transcript-context.ts';
import { appendToUserMessage, lastOwnerMessageIndex } from './ephemeral-context.middleware.ts';

/**
 * Adds bounded canonical voice evidence to provider requests without changing stored history.
 * Compose after compaction and before cache/budget middleware. Reads once per model attempt;
 * later attempts read afresh, including typed follow-ups after voice has ended.
 */
export class VoiceTranscriptContextMiddleware implements KernelModelMiddleware {
  readonly #reader: VoiceTranscriptContextReader;

  constructor(backend: Pick<StateBackend, 'load'>, sessionId: string) {
    this.#reader = new VoiceTranscriptContextReader(backend, sessionId);
  }

  create(ctx: KernelModelMiddlewareContext): LanguageModelMiddleware {
    let block: Promise<string> | undefined;
    let anchor: { index: number; mid: string | undefined } | undefined;
    return {
      specificationVersion: 'v3',
      transformParams: async ({ params }) => {
        const signal = ctx.abortSignal ?? params.abortSignal;
        signal?.throwIfAborted();
        if (!params.prompt.some((message) => message.role === 'user')) return params;
        block ??= this.#reader.read(signal);
        const evidence = await abortable(block, signal);
        // Earlier versions could snapshot this generated block as a separate user message.
        const prompt = params.prompt.filter(
          (message) => message.providerOptions?.agentplace?.type !== 'voice-transcript-context',
        );
        const previousIndex = anchor?.mid
          ? prompt.findIndex((message) => message.providerOptions?.agentplace?.mid === anchor?.mid)
          : anchor?.index;
        if (previousIndex === undefined || prompt[previousIndex]?.role !== 'user') {
          anchor = this.#anchor(prompt);
        } else if (anchor) {
          anchor.index = previousIndex;
        }
        return { ...params, prompt: appendToUserMessage(prompt, evidence, anchor?.index ?? -1) };
      },
    };
  }

  // Steering must not move evidence out of the prefix already sent in this attempt.
  // Re-anchor only when compaction has retired the original message.
  #anchor(prompt: LanguageModelV3Message[]): { index: number; mid: string | undefined } {
    const index = lastOwnerMessageIndex(prompt);
    const mid = prompt[index]?.providerOptions?.agentplace?.mid;
    return { index, mid: typeof mid === 'string' ? mid : undefined };
  }
}
