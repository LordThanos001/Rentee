import { isJSONValue, type JSONValue, type LanguageModelV3Prompt } from '@ai-sdk/provider';

function orderedJson(value: JSONValue): JSONValue {
  if (Array.isArray(value)) return value.map(orderedJson);
  if (value === null || typeof value !== 'object') return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .flatMap((key) => {
        const entry = value[key];
        return entry === undefined ? [] : [[key, orderedJson(entry)]];
      }),
  );
}

/**
 * Storage maps do not preserve key order. Normalize structured tool payloads before
 * the provider serializes them, including JSON results that become provider text.
 * Preserve textual results, arrays, reasoning/signatures and canonical history.
 */
export function normalizeToolPayloads(prompt: LanguageModelV3Prompt): LanguageModelV3Prompt {
  return prompt.map((message) => {
    if (message.role === 'assistant') {
      return {
        ...message,
        content: message.content.map((part) => {
          if (part.type !== 'tool-call' || !isJSONValue(part.input)) return part;
          return { ...part, input: orderedJson(part.input) };
        }),
      };
    }
    if (message.role === 'tool') {
      return {
        ...message,
        content: message.content.map((part) => {
          if (
            part.type !== 'tool-result' ||
            (part.output.type !== 'json' && part.output.type !== 'error-json')
          )
            return part;
          return { ...part, output: { ...part.output, value: orderedJson(part.output.value) } };
        }),
      };
    }
    return message;
  });
}
