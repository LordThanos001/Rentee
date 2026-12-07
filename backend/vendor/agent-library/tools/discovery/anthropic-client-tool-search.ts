import { jsonSchema, type ToolResultOutput } from '@ai-sdk/provider-utils';
import { tool, type Tool } from 'ai';
import { z } from 'zod';
import { ToolModel } from '../tool-model.ts';
import type { IToolRegistry } from '../tool-registry.ts';
import type { BoundedToolSelector } from './bounded-tool-selector.ts';
import { discoveryMenu, groupMembers } from './discovery-menu.ts';

const searchInput = z.object({
  namespaces: z.array(z.string()).min(1),
  query: z.string().optional(),
  toolNames: z.array(z.string()).optional(),
});
const searchOutput = z.object({ tools: z.array(z.string()), omitted: z.number().optional() });

/**
 * A client-executed `tool_search` for Anthropic Messages routes. It offers the same group menu as
 * the OpenAI search and answers with one `tool_reference` block per member of the chosen groups,
 * which loads those deferred definitions. An unknown namespace yields no references.
 */
export function createAnthropicClientToolSearch(
  registry: IToolRegistry,
  selector?: BoundedToolSelector,
): Tool<unknown, unknown> {
  const menu = discoveryMenu(registry, selector !== undefined);
  return tool<unknown, unknown>({
    description: menu.description,
    inputSchema: jsonSchema(menu.parameters),
    execute: async (input, { abortSignal }) => {
      abortSignal?.throwIfAborted();
      const parsed = searchInput.safeParse(input);
      if (!parsed.success) return { tools: [] };
      const namespaces = new Set(parsed.data.namespaces);
      const selected = selector ? await selector.select(parsed.data) : undefined;
      const tools = selected
        ? selected.tools.map((member) => member.name)
        : [...namespaces].flatMap((name) =>
            groupMembers(registry, name).map((member) => member.getName()),
          );
      abortSignal?.throwIfAborted();
      if (selected) return { tools, omitted: selected.omitted };
      return { tools };
    },
    toModelOutput: ({ output }) => toolReferences(output),
  });
}

function toolReferences(output: unknown): ToolResultOutput {
  const parsed = searchOutput.safeParse(output);
  const names = parsed.success ? parsed.data.tools : [];
  // Anthropic rejects tool references mixed with text. Omission counts remain in execution output.
  return {
    type: 'content',
    value: names.map((toolName) => ({
      type: 'custom',
      providerOptions: { anthropic: { type: 'tool-reference', toolName } },
    })),
  };
}

/**
 * The `tool_search` tool for Anthropic Messages routes. Register it in the run's registry next to
 * tools that carry `discovery`; its menu reflects that registry each time the run builds its tools.
 */
export class AnthropicClientToolSearchTool extends ToolModel {
  readonly #registry: IToolRegistry;
  readonly #selector: BoundedToolSelector | undefined;

  constructor(registry: IToolRegistry, selector?: BoundedToolSelector) {
    super({
      name: 'tool_search',
      description: 'Find specialist tools.',
      toolType: 'tool_search',
      parametersSchema: z.object({}),
    });
    this.#registry = registry;
    this.#selector = selector;
  }

  getAiSdkTool(): Tool<unknown, unknown> {
    return createAnthropicClientToolSearch(this.#registry, this.#selector);
  }
}
