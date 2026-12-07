import type {
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3ProviderTool,
} from '@ai-sdk/provider';
import type { LanguageModelMiddleware } from 'ai';
import type { KernelModelMiddleware } from '../../kernel/middlewares/types.ts';
import { isRecord } from '../../util/type-guards.ts';

type RequestTool = LanguageModelV3FunctionTool | LanguageModelV3ProviderTool;

/**
 * Keep executable SDK tools locally, but count and send only the native search and the eager
 * catalog. With the client `tool_search` tool, every request follows two rules:
 *
 * 1. No deferred definition is sent in `tools`. A deferred definition reaches the model only
 *    through a search output in history, so `tools` depends on the registry and never on history.
 *    Responses caches the request from its tool list onward.
 * 2. Every call to a deferred tool that names no namespace gets its namespace; a call that names
 *    one keeps it. Responses accepts a replayed call whose definition the request lacks, but
 *    rejects a call without its namespace once a search loaded its tool (400 "Missing namespace
 *    for function_call").
 *
 * Changed messages are copies; stored history is never modified.
 */
export class OpenAIClientToolSearchMiddleware implements KernelModelMiddleware {
  create(): LanguageModelMiddleware {
    return {
      specificationVersion: 'v3',
      transformParams: async ({ params }) => {
        const tools = params.tools ?? [];
        const clientSearch = tools.some(
          (tool) =>
            tool.type === 'provider' &&
            tool.id === 'openai.tool_search' &&
            tool.args.execution === 'client',
        );
        if (!clientSearch) {
          return params;
        }
        return {
          ...params,
          prompt: withNamespaces(params.prompt, deferredNamespaces(tools)),
          tools: tools.filter((tool) => !isDeferred(tool)),
        };
      },
    };
  }
}

function isDeferred(tool: RequestTool): boolean {
  return tool.type === 'function' && tool.providerOptions?.openai?.deferLoading === true;
}

function deferredNamespaces(tools: readonly RequestTool[]): Map<string, string> {
  const namespaces = new Map<string, string>();
  for (const tool of tools) {
    const namespace =
      tool.type === 'function' ? tool.providerOptions?.openai?.namespace : undefined;
    if (isDeferred(tool) && isRecord(namespace) && typeof namespace.name === 'string') {
      namespaces.set(tool.name, namespace.name);
    }
  }
  return namespaces;
}

function withNamespaces(
  prompt: LanguageModelV3Prompt,
  namespaces: ReadonlyMap<string, string>,
): LanguageModelV3Prompt {
  return prompt.map((message) => {
    if (message.role !== 'assistant') {
      return message;
    }
    let changed = false;
    const content = message.content.map((part) => {
      if (part.type !== 'tool-call' || part.providerOptions?.openai?.namespace !== undefined) {
        return part;
      }
      const namespace = namespaces.get(part.toolName);
      if (!namespace) {
        return part;
      }
      changed = true;
      return {
        ...part,
        providerOptions: {
          ...part.providerOptions,
          openai: { ...part.providerOptions?.openai, namespace },
        },
      };
    });
    return changed ? { ...message, content } : message;
  });
}
