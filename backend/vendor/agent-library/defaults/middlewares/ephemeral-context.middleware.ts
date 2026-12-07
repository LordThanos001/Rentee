import type { LanguageModelMiddleware } from 'ai';
import type { LanguageModelV3Message } from '@ai-sdk/provider';
import type { KernelModelMiddleware } from '../../kernel/middlewares/types.ts';
import { isSystemAuthored } from '../../kernel/utils/message-parts.ts';

/**
 * Index of the last user message the owner wrote, or -1. A system-authored note (continuation
 * feedback, voice context, a compaction summary) is skipped: context anchored there would move
 * whenever the host adds a note, and the owner's message would change bytes between requests.
 */
export function lastOwnerMessageIndex(prompt: LanguageModelV3Message[]): number {
  return prompt.findLastIndex((message) => message.role === 'user' && !isSystemAuthored(message));
}

/** Immutably append one ephemeral context block to the owner's final user message. */
export function appendToLastUserMessage(
  prompt: LanguageModelV3Message[],
  block: string,
): LanguageModelV3Message[] {
  return appendToUserMessage(prompt, block, lastOwnerMessageIndex(prompt));
}

/** Append context to an explicitly anchored user without changing canonical messages. */
export function appendToUserMessage(
  prompt: LanguageModelV3Message[],
  block: string,
  userIndex: number,
): LanguageModelV3Message[] {
  if (!block || userIndex < 0) return prompt;
  const target = prompt[userIndex];
  if (!target || target.role !== 'user') return prompt;
  let lastTextIndex = -1;
  target.content.forEach((part, index) => {
    if (part.type === 'text') {
      lastTextIndex = index;
    }
  });

  const nextContent = [...target.content];
  if (lastTextIndex >= 0) {
    const part = nextContent[lastTextIndex];
    if (part.type === 'text') {
      nextContent[lastTextIndex] = { ...part, text: `${part.text}\n\n${block}` };
    }
  } else {
    nextContent.push({ type: 'text', text: block });
  }
  const nextMessage = { ...target, content: nextContent };
  return prompt.map((message, index) => (index === userIndex ? nextMessage : message));
}

/** Read context afresh for every model call without persisting it in turn history. */
export function createEphemeralContextMiddleware(
  readBlock: () => Promise<string>,
): KernelModelMiddleware {
  return {
    create(): LanguageModelMiddleware {
      return {
        specificationVersion: 'v3',
        transformParams: async ({ params }) => {
          const block = await readBlock();
          if (!block) {
            return params;
          }
          return { ...params, prompt: appendToLastUserMessage(params.prompt, block) };
        },
      };
    },
  };
}
