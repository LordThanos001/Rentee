import type {
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  SharedV3ProviderMetadata,
} from '@ai-sdk/provider';
import type { LanguageModelMiddleware } from 'ai';

/** Share the exact reasoning projection between model dispatch and token counting. */
export function normalizeReasoningPrompt(
  prompt: LanguageModelV3Prompt,
  origin: string,
): LanguageModelV3Prompt {
  return prompt.flatMap((message): LanguageModelV3Prompt => {
    if (message.role !== 'assistant') {
      return [message];
    }
    const content = message.content.filter(
      (part) =>
        part.type !== 'reasoning' || part.providerOptions?.agentplace?.reasoningOrigin === origin,
    );
    if (content.length === message.content.length) {
      return [message];
    }
    return content.length ? [{ ...message, content }] : [];
  });
}

/**
 * OpenAI and Mantle share the SDK's `openai` metadata namespace, but cannot decrypt
 * each other's reasoning. Keep only reasoning tagged by this transport/model;
 * legacy untagged reasoning is omitted from the prompt, never from stored history.
 */
export function reasoningOriginMiddleware(origin: string): LanguageModelMiddleware {
  function stamp(metadata: SharedV3ProviderMetadata | undefined): SharedV3ProviderMetadata {
    return {
      ...metadata,
      agentplace: { ...metadata?.agentplace, reasoningOrigin: origin },
    };
  }

  return {
    specificationVersion: 'v3',
    async transformParams({ params }) {
      return { ...params, prompt: normalizeReasoningPrompt(params.prompt, origin) };
    },
    async wrapGenerate({ doGenerate }) {
      const result = await doGenerate();
      return {
        ...result,
        content: result.content.map((part) =>
          part.type === 'reasoning'
            ? { ...part, providerMetadata: stamp(part.providerMetadata) }
            : part,
        ),
      };
    },
    async wrapStream({ doStream }) {
      const result = await doStream();
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
            transform(part, controller) {
              if (
                part.type === 'reasoning-start' ||
                ((part.type === 'reasoning-delta' || part.type === 'reasoning-end') &&
                  part.providerMetadata !== undefined)
              ) {
                controller.enqueue({ ...part, providerMetadata: stamp(part.providerMetadata) });
              } else {
                controller.enqueue(part);
              }
            },
          }),
        ),
      };
    },
  };
}
