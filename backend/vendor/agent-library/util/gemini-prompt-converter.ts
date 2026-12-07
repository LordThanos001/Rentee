/** Count the supported Google request representation, including replay evidence. */
import type { LanguageModelV3CallOptions, LanguageModelV3Prompt } from '@ai-sdk/provider';
import { isRecord } from './type-guards.ts';
type Part = Record<string, unknown>;
export type GeminiCountTokensParams = {
  contents: Array<{ role: 'user' | 'model'; parts: Part[] }>;
  systemInstruction?: { parts: Part[] };
  tools?: unknown[];
  [key: string]: unknown;
};
const GEMINI_SCHEMA_FIELDS = new Set([
  'type',
  'format',
  'title',
  'description',
  'nullable',
  'enum',
  'items',
  'properties',
  'required',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'default',
  'example',
  'anyOf',
]);

/**
 * Reduce a JSON Schema to the subset Gemini's Schema proto accepts.
 * Tuple-form `items` collapses to its first entry; a `type` array
 * (e.g. ['string', 'null']) becomes a single type plus `nullable`.
 * Lossy by design — the result only needs to be valid and roughly
 * token-equivalent for counting, not semantically exact.
 */
function sanitizeParametersSchema(schema: unknown): Record<string, unknown> | undefined {
  if (!isRecord(schema)) {
    return undefined;
  }

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!GEMINI_SCHEMA_FIELDS.has(key)) {
      continue;
    }

    switch (key) {
      case 'type': {
        if (Array.isArray(value)) {
          const nonNull = value.find((t) => t !== 'null');
          if (typeof nonNull === 'string') {
            result['type'] = nonNull;
          }
          if (value.includes('null')) {
            result['nullable'] = true;
          }
        } else {
          result['type'] = value;
        }
        break;
      }
      case 'properties': {
        if (isRecord(value)) {
          const sanitized: Record<string, unknown> = {};
          for (const [propName, propSchema] of Object.entries(value)) {
            const clean = sanitizeParametersSchema(propSchema);
            if (clean !== undefined) {
              sanitized[propName] = clean;
            }
          }
          result['properties'] = sanitized;
        }
        break;
      }
      case 'items': {
        const first = Array.isArray(value) ? value[0] : value;
        const clean = sanitizeParametersSchema(first);
        if (clean !== undefined) {
          result['items'] = clean;
        }
        break;
      }
      case 'anyOf': {
        if (Array.isArray(value)) {
          const variants = value
            .map((v) => sanitizeParametersSchema(v))
            .filter((v): v is Record<string, unknown> => v !== undefined);
          if (variants.length > 0) {
            result['anyOf'] = variants;
          }
        }
        break;
      }
      default:
        result[key] = value;
    }
  }
  return result;
}

export function buildGeminiCountTokensParams(
  prompt: LanguageModelV3Prompt,
  tools: LanguageModelV3CallOptions['tools'],
  options?: LanguageModelV3CallOptions,
  modelId = '',
  provider = 'google.vertex.chat',
): GeminiCountTokensParams | null {
  if (tools?.some((tool) => tool.type !== 'function')) {
    return null;
  }
  const contents: GeminiCountTokensParams['contents'] = [];
  const system: Part[] = [];
  const vertex = provider.includes('vertex');
  const gemini3 = modelId.includes('gemini-3');
  for (const message of prompt) {
    if (message.role === 'system') {
      if (contents.length) {
        return null;
      }
      system.push({ text: message.content });
      continue;
    }
    const parts: Part[] = [];
    let signedCall = false;
    for (const part of message.content) {
      const metadata =
        part.providerOptions?.google ??
        part.providerOptions?.googleVertex ??
        part.providerOptions?.vertex;
      if (metadata?.serverToolCallId != null) {
        return null;
      }
      let signature =
        metadata?.thoughtSignature != null ? String(metadata.thoughtSignature) : undefined;
      const replay =
        message.role === 'assistant' && signature != null ? { thoughtSignature: signature } : {};
      if (part.type === 'text' || part.type === 'reasoning') {
        if (part.text || message.role === 'user') {
          parts.push({
            text: part.text,
            ...(part.type === 'reasoning' && { thought: true }),
            ...replay,
          });
        }
      } else if (part.type === 'file') {
        const mediaType = part.mediaType === 'image/*' ? 'image/jpeg' : part.mediaType;
        if (part.data instanceof URL) {
          if (message.role === 'assistant') {
            return null;
          }
          parts.push({ fileData: { mimeType: mediaType, fileUri: part.data.toString() } });
        } else {
          parts.push({
            inlineData: {
              mimeType: mediaType,
              data:
                typeof part.data === 'string'
                  ? part.data
                  : Buffer.from(part.data).toString('base64'),
            },
            ...(metadata?.thought === true && { thought: true }),
            ...replay,
          });
        }
      } else if (part.type === 'tool-call') {
        if (part.providerExecuted) {
          return null;
        }
        if (signature != null) {
          signedCall = true;
        } else if (gemini3 && !signedCall) {
          signature = 'skip_thought_signature_validator';
        }
        parts.push({
          functionCall: {
            ...(!vertex && { id: part.toolCallId }),
            name: part.toolName,
            args: part.input,
          },
          ...(signature != null && { thoughtSignature: signature }),
        });
      } else if (part.type === 'tool-result') {
        const output = part.output;
        let content: unknown;
        const media: Part[] = [];
        if (output.type === 'content') {
          if (!gemini3) {
            return null;
          }
          const text: string[] = [];
          for (const item of output.value) {
            if (item.type === 'text') {
              text.push(item.text);
            } else if (item.type === 'image-data' || item.type === 'file-data') {
              media.push({ inlineData: { mimeType: item.mediaType, data: item.data } });
            } else {
              return null;
            }
          }
          content = text.join('\n') || 'Tool executed successfully.';
        } else if (output.type === 'execution-denied') {
          content = output.reason ?? 'Tool call execution denied.';
        } else {
          content = output.value;
        }
        parts.push({
          functionResponse: {
            ...(!vertex && { id: part.toolCallId }),
            name: part.toolName,
            response: { name: part.toolName, content },
            ...(media.length && { parts: media }),
          },
        });
      } else {
        return null;
      }
    }
    contents.push({ role: message.role === 'assistant' ? 'model' : 'user', parts });
  }
  if (!contents.length) {
    return null;
  }
  const result: GeminiCountTokensParams = {
    contents,
    ...(system.length && { systemInstruction: { parts: system } }),
  };
  if (tools?.length) {
    result.tools = [
      {
        functionDeclarations: tools.map((tool) => {
          if (tool.type !== 'function') {
            throw new Error('Unsupported tool');
          }
          const parameters = sanitizeParametersSchema(tool.inputSchema);
          return {
            name: tool.name,
            ...(tool.description && { description: tool.description }),
            ...(parameters && { parameters }),
          };
        }),
      },
    ];
  }
  // These options alter the request outside contents. Until the route's count API
  // representation is verified, a labeled fallback is safer than omitting them.
  const settings =
    options?.providerOptions?.google ??
    options?.providerOptions?.googleVertex ??
    options?.providerOptions?.vertex;
  if (
    options?.responseFormat?.type === 'json' ||
    options?.toolChoice ||
    settings?.cachedContent ||
    settings?.mediaResolution ||
    settings?.responseModalities
  ) {
    return null;
  }
  return result;
}
