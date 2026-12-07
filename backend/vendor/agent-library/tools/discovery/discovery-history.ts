import { isJSONObject, type JSONArray, type JSONValue } from '@ai-sdk/provider';
import type { ModelMessage, ToolResultPart } from '@ai-sdk/provider-utils';
import type { ModelProtocol } from '../../util/model-protocol.ts';
import { isRecord } from '../../util/type-guards.ts';
import type { IToolRegistry } from '../tool-registry.ts';

/**
 * Which `tool_search` produced a stored search record: Anthropic's hosted regex search, the
 * Anthropic client search or the OpenAI client search. Replaying a record needs the search tool of
 * its family.
 */
export type ToolSearchFamily = 'anthropic-hosted' | 'anthropic-client' | 'openai';

const FOREIGN_DISCOVERY_TEXT = 'Specialist tool discovery was performed for the previous model.';

const FAMILY_PROTOCOL: Record<ToolSearchFamily, ModelProtocol> = {
  'anthropic-hosted': 'anthropic-messages',
  'anthropic-client': 'anthropic-messages',
  openai: 'openai-responses',
};

function searchCallFamily(input: unknown): ToolSearchFamily | undefined {
  if (!isRecord(input)) {
    return undefined;
  }
  if (typeof input.pattern === 'string') {
    return 'anthropic-hosted';
  }
  if ('call_id' in input) {
    return 'openai';
  }
  return Array.isArray(input.namespaces) ? 'anthropic-client' : undefined;
}

/**
 * Whether stored history holds a `tool_search` call of `family`. This inspects history; resolved
 * model/API capability determines which helper the host registers for a new run.
 */
export function historyHasToolSearch(
  messages: readonly unknown[],
  family: ToolSearchFamily,
): boolean {
  return messages.some(
    (message) =>
      isRecord(message) &&
      Array.isArray(message.content) &&
      message.content.some(
        (part) =>
          isRecord(part) &&
          part.type === 'tool-call' &&
          part.toolName === 'tool_search' &&
          searchCallFamily(part.input) === family,
      ),
  );
}

/**
 * Projects stored `tool_search` records for `protocol`. A result belongs to the family of the call
 * with its id. Records of a family native to `protocol` replay with references to tools `registry`
 * no longer holds removed; every other record becomes plain text.
 */
export function projectToolDiscoveryHistory(
  messages: ModelMessage[],
  protocol: ModelProtocol,
  registry: IToolRegistry,
): ModelMessage[] {
  const search = registry.getToolByName('tool_search')?.getAiSdkTool();
  let activeFamily: ToolSearchFamily | undefined;
  if (
    protocol === 'openai-responses' &&
    search?.type === 'provider' &&
    search.id === 'openai.tool_search'
  )
    activeFamily = 'openai';
  if (protocol === 'anthropic-messages' && search) {
    if (search.type !== 'provider') activeFamily = 'anthropic-client';
    else if (search.id.startsWith('anthropic.tool_search')) activeFamily = 'anthropic-hosted';
  }
  const projection: Projection = { protocol, registry, activeFamily, callFamilies: new Map() };
  return messages.map((message) => projectMessage(message, projection));
}

interface Projection {
  protocol: ModelProtocol;
  registry: IToolRegistry;
  activeFamily: ToolSearchFamily | undefined;
  callFamilies: Map<string, ToolSearchFamily>;
}

function nativeFamily(
  projection: Projection,
  family: ToolSearchFamily | undefined,
): family is ToolSearchFamily {
  return (
    family !== undefined &&
    family === projection.activeFamily &&
    FAMILY_PROTOCOL[family] === projection.protocol
  );
}

function projectMessage(message: ModelMessage, projection: Projection): ModelMessage {
  if (message.role === 'tool') {
    const content = message.content.flatMap((part) => {
      if (part.type !== 'tool-result' || part.toolName !== 'tool_search') {
        return [part];
      }
      const family = projection.callFamilies.get(part.toolCallId);
      if (!nativeFamily(projection, family)) {
        return [];
      }
      return [projectDiscoveryResult(part, family, projection.registry)];
    });
    if (
      content.every((part, index) => part === message.content[index]) &&
      content.length === message.content.length
    ) {
      return message;
    }
    if (content.length > 0) {
      return { ...message, content };
    }
    const agentplace = isRecord(message.providerOptions?.agentplace)
      ? message.providerOptions.agentplace
      : {};
    return {
      role: 'user',
      content: FOREIGN_DISCOVERY_TEXT,
      providerOptions: {
        agentplace: {
          ...(typeof agentplace.mid === 'string' ? { mid: agentplace.mid } : {}),
          injected: true,
          authored: 'system',
        },
      },
    };
  }
  if (message.role !== 'assistant' || !Array.isArray(message.content)) {
    return message;
  }
  return {
    ...message,
    content: message.content.map((part) => {
      if (part.type !== 'tool-call' && part.type !== 'tool-result') {
        return part;
      }
      if (part.toolName !== 'tool_search') {
        if (
          part.type === 'tool-call' &&
          projection.protocol === 'openai-responses' &&
          projection.activeFamily !== 'openai' &&
          part.providerOptions?.openai?.namespace !== undefined
        ) {
          const { namespace: _namespace, ...openai } = part.providerOptions.openai;
          return { ...part, providerOptions: { ...part.providerOptions, openai } };
        }
        return part;
      }
      if (part.type === 'tool-call') {
        const family = searchCallFamily(part.input);
        if (family) {
          projection.callFamilies.set(part.toolCallId, family);
        }
        return nativeFamily(projection, family)
          ? part
          : { type: 'text', text: FOREIGN_DISCOVERY_TEXT };
      }
      const family = projection.callFamilies.get(part.toolCallId);
      return nativeFamily(projection, family)
        ? projectDiscoveryResult(part, family, projection.registry)
        : { type: 'text', text: FOREIGN_DISCOVERY_TEXT };
    }),
  };
}

function projectDiscoveryResult(
  part: ToolResultPart,
  family: ToolSearchFamily,
  registry: IToolRegistry,
): ToolResultPart {
  if (family === 'anthropic-client') {
    return projectToolReferences(part, registry);
  }
  if (part.output.type !== 'json') {
    return part;
  }
  const value = part.output.value;
  const container = isRecord(value) && isJSONObject(value) ? value : undefined;
  const original = container ? container.tools : value;
  const tools = availableReferences(original, registry);
  if (tools === original) {
    return part;
  }
  return {
    ...part,
    output: { ...part.output, value: container ? { ...container, tools } : tools },
  };
}

function availableReferences(tools: JSONValue | undefined, registry: IToolRegistry): JSONArray {
  if (!Array.isArray(tools)) {
    throw new Error('Unrecognized native tool discovery replay');
  }
  const available = tools.flatMap((tool) => {
    if (!isJSONObject(tool)) {
      throw new Error('Unrecognized native tool discovery reference');
    }
    if (tool.type === 'namespace') {
      const members = availableReferences(tool.tools, registry);
      if (members.length === 0) {
        return [];
      }
      return [members === tool.tools ? tool : { ...tool, tools: members }];
    }
    const name = tool.toolName ?? tool.name;
    if (typeof name !== 'string') {
      throw new Error('Unrecognized native tool discovery reference');
    }
    return registry.getToolByName(name) ? [tool] : [];
  });
  return available.length === tools.length &&
    available.every((tool, index) => tool === tools[index])
    ? tools
    : available;
}

function projectToolReferences(part: ToolResultPart, registry: IToolRegistry): ToolResultPart {
  if (part.output.type !== 'content') {
    return part;
  }
  const value = part.output.value.filter((item) => {
    const reference = item.type === 'custom' ? item.providerOptions?.anthropic : undefined;
    if (!isRecord(reference) || reference.type !== 'tool-reference') {
      return true;
    }
    return typeof reference.toolName === 'string' && !!registry.getToolByName(reference.toolName);
  });
  return value.length === part.output.value.length
    ? part
    : { ...part, output: { ...part.output, value } };
}
