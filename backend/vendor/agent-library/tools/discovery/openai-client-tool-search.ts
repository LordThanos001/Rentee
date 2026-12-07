import { isJSONObject, type JSONObject } from '@ai-sdk/provider';
import {
  asSchema,
  createProviderToolFactoryWithOutputSchema,
  lazySchema,
  zodSchema,
} from '@ai-sdk/provider-utils';
import type { Tool } from 'ai';
import { z } from 'zod';
import { z as zodV4 } from 'zod/v4';
import type { ToolDiscovery } from '../../kernel/tooling.ts';
import { discoveryMenu } from './discovery-menu.ts';
import type { BoundedToolSelector } from './bounded-tool-selector.ts';
import { ToolModel } from '../tool-model.ts';
import type { IToolRegistry } from '../tool-registry.ts';

/** `@ai-sdk/openai`'s `openai.tools.toolSearch`, built from the same id and schemas. */
const toolSearch = createProviderToolFactoryWithOutputSchema<
  unknown,
  unknown,
  { execution: 'client'; description: string; parameters: JSONObject }
>({
  id: 'openai.tool_search',
  inputSchema: lazySchema(() =>
    zodSchema(
      zodV4.object({
        arguments: zodV4.unknown().optional(),
        call_id: zodV4.string().nullish(),
      }),
    ),
  ),
  outputSchema: lazySchema(() =>
    zodSchema(zodV4.object({ tools: zodV4.array(zodV4.record(zodV4.string(), zodV4.unknown())) })),
  ),
});

const searchInput = z.object({
  arguments: z.object({
    namespaces: z.array(z.string()).min(1),
    query: z.string().optional(),
    toolNames: z.array(z.string()).optional(),
  }),
});

export function createOpenAIClientToolSearch(
  registry: IToolRegistry,
  selector?: BoundedToolSelector,
  fixedGroups?: readonly ToolDiscovery['group'][],
): Tool<unknown, unknown> {
  const menu = discoveryMenu(registry, selector !== undefined, fixedGroups);
  const groups = menu.groups;
  return toolSearch({
    execution: 'client',
    description: menu.description,
    parameters: menu.parameters,
    execute: async (input, { abortSignal }) => {
      abortSignal?.throwIfAborted();
      const parsed = searchInput.safeParse(input);
      if (!parsed.success) {
        return { tools: [] };
      }
      const { namespaces } = parsed.data.arguments;
      const selection = selector ? await selector.select(parsed.data.arguments) : undefined;
      const selected = selection?.tools ?? registry.getAllTools();
      const tools: JSONObject[] = [];
      for (const name of new Set(namespaces)) {
        const group = groups.get(name);
        if (!group) {
          continue;
        }
        const members = selected.filter((tool) => tool.discovery?.group.name === name);
        if (members.length === 0) continue;
        const definitions = await Promise.all(members.map(discoveredFunction));
        tools.push({
          type: 'namespace',
          ...group,
          ...(selection && selection.omitted > 0
            ? {
                description: `${group.description} ${selection.omitted} matching integration operations omitted. Narrow the query.`,
              }
            : {}),
          tools: definitions,
        });
      }
      abortSignal?.throwIfAborted();
      return { tools };
    },
  });
}

async function discoveredFunction(tool: ToolModel): Promise<JSONObject> {
  const parameters = await asSchema(tool.getDefinition().parameters).jsonSchema;
  if (!isJSONObject(parameters)) {
    throw new Error(`Invalid tool schema: ${tool.getName()}`);
  }
  return {
    type: 'function',
    name: tool.getName(),
    description: tool.getDescription(),
    parameters,
    strict: false,
    defer_loading: true,
  };
}

/**
 * The `tool_search` tool for OpenAI Responses routes. Register it in the run's registry next to
 * tools that carry `discovery`. A host can declare a fixed menu. Search always uses current members.
 */
export class OpenAIClientToolSearchTool extends ToolModel {
  readonly #registry: IToolRegistry;
  readonly #selector?: BoundedToolSelector;
  readonly #fixedGroups?: readonly ToolDiscovery['group'][];

  constructor(
    registry: IToolRegistry,
    selector?: BoundedToolSelector,
    fixedGroups?: readonly ToolDiscovery['group'][],
  ) {
    super({
      name: 'tool_search',
      description: 'Find specialist tools.',
      toolType: 'tool_search',
      parametersSchema: z.object({}),
    });
    this.#registry = registry;
    this.#selector = selector;
    this.#fixedGroups = fixedGroups;
  }

  getAiSdkTool(): Tool<unknown, unknown> {
    return createOpenAIClientToolSearch(this.#registry, this.#selector, this.#fixedGroups);
  }
}
