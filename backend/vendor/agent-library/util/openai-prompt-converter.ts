/** Converts supported Responses inputs without discarding media or opaque replay evidence. */
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Prompt,
  LanguageModelV3ToolResultOutput,
} from '@ai-sdk/provider';
import { isRecord } from './type-guards.ts';

type Item = Record<string, unknown>;
export type OpenAIInputTokensParams = {
  model: string;
  input: Item[];
  tools?: Item[];
  [key: string]: unknown;
};

function toolOutput(output: LanguageModelV3ToolResultOutput): string | Item[] | null {
  if (output.type === 'text' || output.type === 'error-text') {
    return output.value;
  }
  if (output.type === 'json' || output.type === 'error-json') {
    return JSON.stringify(output.value);
  }
  if (output.type === 'execution-denied') {
    return output.reason ?? 'Tool call execution denied.';
  }
  if (output.type !== 'content') {
    return null;
  }
  const parts: Item[] = [];
  for (const part of output.value) {
    const detail = part.providerOptions?.openai?.imageDetail;
    const cache = part.providerOptions?.openai?.promptCacheBreakpoint;
    let converted: Item;
    if (part.type === 'text') {
      converted = { type: 'input_text', text: part.text };
    } else if (part.type === 'image-data') {
      converted = {
        type: 'input_image',
        image_url: `data:${part.mediaType};base64,${part.data}`,
        detail,
      };
    } else if (part.type === 'image-url') {
      converted = { type: 'input_image', image_url: part.url, detail };
    } else if (part.type === 'file-data') {
      converted = {
        type: 'input_file',
        filename: part.filename ?? 'data',
        file_data: `data:${part.mediaType};base64,${part.data}`,
      };
    } else if (part.type === 'file-url') {
      converted = { type: 'input_file', file_url: part.url };
    } else {
      return null;
    }
    if (cache) {
      converted.prompt_cache_breakpoint = cache;
    }
    parts.push(converted);
  }
  return parts;
}

export function buildOpenAIInputTokensParams(
  prompt: LanguageModelV3Prompt,
  tools: LanguageModelV3CallOptions['tools'],
  model: string,
  options?: LanguageModelV3CallOptions,
): OpenAIInputTokensParams | null {
  const input: Item[] = [];
  const settings = options?.providerOptions?.openai ?? {};
  const reasoningItems = new Map<string, Item>();
  if (tools?.some((tool) => tool.type !== 'function' && tool.id !== 'openai.tool_search')) {
    return null;
  }
  for (const message of prompt) {
    if (message.role === 'system') {
      const role = /^(o\d|gpt-[5-9])/.test(model) ? 'developer' : 'system';
      input.push({ role, content: message.content });
      continue;
    }
    if (message.role === 'user') {
      const content: Item[] = [];
      for (const part of message.content) {
        if (part.type === 'text') {
          content.push({ type: 'input_text', text: part.text });
        } else if (part.type === 'file') {
          const data = part.data;
          const mediaType = part.mediaType === 'image/*' ? 'image/jpeg' : part.mediaType;
          const base64 = data instanceof Uint8Array ? Buffer.from(data).toString('base64') : data;
          const fileId = typeof data === 'string' && data.startsWith('file-');
          if (mediaType.startsWith('image/')) {
            const item: Item = {
              type: 'input_image',
              detail: part.providerOptions?.openai?.imageDetail,
            };
            if (data instanceof URL) {
              item.image_url = data.toString();
            } else if (fileId) {
              item.file_id = data;
            } else {
              item.image_url = `data:${mediaType};base64,${base64}`;
            }
            content.push(item);
          } else if (data instanceof URL) {
            content.push({ type: 'input_file', file_url: data.toString() });
          } else if (fileId) {
            content.push({ type: 'input_file', file_id: data });
          } else {
            content.push({
              type: 'input_file',
              filename: part.filename ?? 'data',
              file_data: `data:${mediaType};base64,${base64}`,
            });
          }
        } else {
          return null;
        }
      }
      input.push({ role: 'user', content });
      continue;
    }
    for (const part of message.content) {
      if (part.type === 'tool-result') {
        if (part.toolName === 'tool_search') {
          if (
            part.output.type !== 'json' ||
            !isRecord(part.output.value) ||
            !Array.isArray(part.output.value.tools)
          )
            return null;
          if (message.role === 'assistant') {
            const id = part.providerOptions?.openai?.itemId ?? part.toolCallId;
            input.push(
              settings.store !== false
                ? { type: 'item_reference', id }
                : {
                    type: 'tool_search_output',
                    id,
                    execution: 'server',
                    call_id: null,
                    status: 'completed',
                    tools: part.output.value.tools,
                  },
            );
          } else {
            input.push({
              type: 'tool_search_output',
              execution: 'client',
              call_id: part.toolCallId,
              status: 'completed',
              tools: part.output.value.tools,
            });
          }
          continue;
        }
        const output = toolOutput(part.output);
        if (output === null) {
          return null;
        }
        input.push({ type: 'function_call_output', call_id: part.toolCallId, output });
      } else if (part.type === 'tool-call') {
        if (part.toolName === 'tool_search') {
          const id = part.providerOptions?.openai?.itemId;
          if (settings.store !== false && typeof id === 'string') {
            input.push({ type: 'item_reference', id });
          } else {
            if (!isRecord(part.input)) return null;
            const callId = part.input.call_id ?? null;
            input.push({
              type: 'tool_search_call',
              id: id ?? part.toolCallId,
              execution: callId !== null ? 'client' : 'server',
              call_id: callId,
              status: 'completed',
              arguments: part.input.arguments,
            });
          }
          continue;
        }
        if (part.providerExecuted) {
          return null;
        }
        input.push({
          type: 'function_call',
          call_id: part.toolCallId,
          name: part.toolName,
          arguments: typeof part.input === 'string' ? part.input : JSON.stringify(part.input ?? {}),
          ...(part.providerOptions?.openai?.namespace != null && {
            namespace: part.providerOptions.openai.namespace,
          }),
        });
      } else if (part.type === 'text') {
        input.push({ role: 'assistant', content: [{ type: 'output_text', text: part.text }] });
      } else if (part.type === 'reasoning') {
        const metadata = part.providerOptions?.openai;
        const id = metadata?.itemId;
        const encrypted = metadata?.reasoningEncryptedContent;
        if (typeof id === 'string' && settings.store !== false) {
          if (!reasoningItems.has(id)) {
            const item = { type: 'item_reference', id };
            reasoningItems.set(id, item);
            input.push(item);
          }
        } else if (typeof encrypted === 'string' || typeof id === 'string') {
          const key = typeof id === 'string' ? id : `part-${input.length}`;
          let item = reasoningItems.get(key);
          if (!item) {
            item = { type: 'reasoning', summary: [], ...(typeof id === 'string' && { id }) };
            reasoningItems.set(key, item);
            input.push(item);
          }
          if (typeof encrypted === 'string') {
            item.encrypted_content = encrypted;
          }
          if (Array.isArray(item.summary) && part.text) {
            item.summary.push({ type: 'summary_text', text: part.text });
          }
        } else if (part.text) {
          return null;
        }
      } else {
        return null;
      }
    }
  }
  if (!input.length) {
    return null;
  }
  const result: OpenAIInputTokensParams = { model, input };
  if (tools?.length) {
    const definitions: Item[] = [];
    const namespaces = new Map<string, Item>();
    for (const tool of tools) {
      if (tool.type === 'provider') {
        definitions.push({ type: 'tool_search', ...tool.args });
        continue;
      }
      const settings = tool.providerOptions?.openai;
      const definition = {
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        ...(tool.strict != null && { strict: tool.strict }),
        ...(settings?.deferLoading != null && { defer_loading: settings.deferLoading }),
      };
      const group = settings?.namespace;
      if (isRecord(group) && typeof group.name === 'string') {
        let namespace = namespaces.get(group.name);
        if (!namespace) {
          namespace = {
            type: 'namespace',
            name: group.name,
            description: group.description,
            tools: [],
          };
          namespaces.set(group.name, namespace);
          definitions.push(namespace);
        }
        if (Array.isArray(namespace.tools)) namespace.tools.push(definition);
      } else definitions.push(definition);
    }
    result.tools = definitions;
  }

  if (options?.toolChoice) {
    result.tool_choice =
      options.toolChoice.type === 'tool'
        ? { type: 'function', name: options.toolChoice.toolName }
        : options.toolChoice.type;
  }
  if (options?.responseFormat?.type === 'json') {
    const format = options.responseFormat;
    result.text = {
      format: format.schema
        ? {
            type: 'json_schema',
            name: format.name ?? 'response',
            description: format.description,
            schema: format.schema,
            strict: true,
          }
        : { type: 'json_object' },
    };
  }
  const mappings: Record<string, string> = {
    previousResponseId: 'previous_response_id',
    conversation: 'conversation',
    instructions: 'instructions',
    parallelToolCalls: 'parallel_tool_calls',
    truncation: 'truncation',
  };
  for (const [key, name] of Object.entries(mappings)) {
    if (settings[key] != null) {
      result[name] = settings[key];
    }
  }
  if (settings.reasoningEffort || settings.reasoningSummary) {
    result.reasoning = { effort: settings.reasoningEffort, summary: settings.reasoningSummary };
  }
  if (isRecord(settings.text)) {
    result.text = settings.text;
  }
  return result;
}
