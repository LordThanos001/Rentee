import { asSchema } from '@ai-sdk/provider-utils';
import { DEFAULT_TOOL_OUTPUT_CHAR_LIMIT } from '../../defaults/middlewares/tool-output-limit.ts';
import { discoveryMenu } from './discovery-menu.ts';
import { z } from 'zod';
import type { ToolDiscovery } from '../../kernel/tooling.ts';
import { ToolModel, type ToolExecuteContext, type ToolExecuteResult } from '../tool-model.ts';
import { ToolRegistry, type IToolRegistry } from '../tool-registry.ts';
import {
  BoundedToolSelector,
  definitionTokens,
  INTEGRATION_SEARCH_LIMITS,
} from './bounded-tool-selector.ts';
import { AnthropicClientToolSearchTool } from './anthropic-client-tool-search.ts';
import { OpenAIClientToolSearchTool } from './openai-client-tool-search.ts';

function notExecuted(reason: string, toolName?: string): ToolExecuteResult {
  const message = `Not executed: ${reason}`;
  return {
    output: message,
    uiProps: { toolName, success: false, error: message, execution: 'not-started' },
  };
}

export type IntegrationDiscoveryMode =
  | 'openai-client-search'
  | 'anthropic-client-search'
  | 'portable';
const searchSchema = z.object({
  query: z.string().min(1).optional(),
  toolNames: z.array(z.string()).optional(),
  namespaces: z.array(z.string()).optional(),
});

/** A registry-local view retains the original executor, identity and host guard bindings. */
export function withToolDiscovery(
  tool: ToolModel,
  discovery: ToolDiscovery | undefined,
  bounded = false,
): ToolModel {
  return new Proxy(tool, {
    get(target, property) {
      if (property === 'discovery') {
        return discovery;
      }
      if (property === 'execute' && bounded && target.execute) {
        return async (input: unknown, ctx: ToolExecuteContext) => {
          ctx.abortSignal?.throwIfAborted();
          if ((await definitionTokens(target)) > INTEGRATION_SEARCH_LIMITS.maxTokens) {
            return notExecuted(
              'operation schema exceeds the discovery limit. Choose a smaller operation.',
              target.name,
            );
          }
          ctx.abortSignal?.throwIfAborted();
          ctx.runner.abortSignal?.throwIfAborted();
          return target.execute?.(input, ctx);
        };
      }
      if (property === 'getDefinition') {
        return () => ({ ...target.getDefinition(), discovery });
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

class IntegrationSearchTool extends ToolModel {
  readonly #selector: BoundedToolSelector;
  constructor(selector: BoundedToolSelector, registry: IToolRegistry) {
    super({
      name: 'SearchIntegrationTools',
      toolType: 'function',
      description: `Find authorized operations by task or exact toolNames. ${discoveryMenu(registry, true).description}`,
      parametersSchema: searchSchema,
      skipOffload: true,
    });
    this.#selector = selector;
  }
  async execute(
    input: z.infer<typeof searchSchema>,
    ctx: ToolExecuteContext,
  ): Promise<ToolExecuteResult> {
    ctx.abortSignal?.throwIfAborted();
    const result = await this.#selector.select(input);
    const tools = await Promise.all(
      result.tools.map(async (tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: await asSchema(tool.getDefinition().parameters).jsonSchema,
      })),
    );
    ctx.abortSignal?.throwIfAborted();
    const output = () =>
      JSON.stringify({
        tools,
        omitted: result.omitted + result.tools.length - tools.length,
        oversized: result.oversized.slice(0, 5),
        oversizedCount: result.oversized.length,
        ...((result.omitted > 0 || tools.length < result.tools.length) && {
          message: 'Narrow the query to find the remaining operations.',
        }),
      });
    // File references and sliced definitions cannot teach the complete executable contract.
    while (output().length > DEFAULT_TOOL_OUTPUT_CHAR_LIMIT && tools.length > 0) {
      tools.pop();
    }
    return { output: output() };
  }
}

class IntegrationCallTool extends ToolModel {
  readonly #registry: IToolRegistry;
  readonly #selector: BoundedToolSelector;
  constructor(registry: IToolRegistry, selector: BoundedToolSelector) {
    super({
      name: 'CallIntegrationTool',
      toolType: 'function',
      description:
        'Execute an authorized operation found with SearchIntegrationTools. Pass its exact toolName and arguments matching its intact schema.',
      parametersSchema: z.object({ toolName: z.string(), arguments: z.record(z.unknown()) }),
    });
    this.#registry = registry;
    this.#selector = selector;
  }
  getDelegatedTool(input: unknown): ToolModel | undefined {
    const parsed = z.object({ toolName: z.string() }).safeParse(input);
    return parsed.success ? this.#registry.getToolByName(parsed.data.toolName) : undefined;
  }
  async execute(
    input: { toolName: string; arguments: Record<string, unknown> },
    ctx: ToolExecuteContext,
  ): Promise<ToolExecuteResult> {
    ctx.abortSignal?.throwIfAborted();
    ctx.runner.abortSignal?.throwIfAborted();
    const tool = this.#registry.getToolByName(input.toolName);
    if (!tool?.execute || !(await this.#selector.canCall(tool))) {
      return notExecuted(
        'operation is unavailable or its schema exceeds the discovery limit.',
        input.toolName,
      );
    }
    const schema = asSchema(tool.getDefinition().parameters);
    // MCP owners supply executable validation on the same normalized discovery schema.
    if (!schema.validate) {
      return notExecuted('operation has no argument validator.', input.toolName);
    }
    const checked = await schema.validate(input.arguments);
    if (!checked.success) {
      return notExecuted(
        'arguments do not match the operation schema. Search for its definition and correct the arguments.',
        input.toolName,
      );
    }
    ctx.abortSignal?.throwIfAborted();
    const result = await tool.execute(checked.value, ctx);
    return { ...result, uiProps: { ...result.uiProps, toolName: tool.name } };
  }
}

/** Hosts choose eligibility and groups; this view never adds permissions to the authorized registry. */
export function integrationToolDiscovery(
  registry: IToolRegistry,
  options: {
    mode: IntegrationDiscoveryMode;
    groupFor: (tool: ToolModel) => ToolDiscovery['group'] | undefined;
    boundedToolNames: ReadonlySet<string>;
    /** Ordered presentation metadata for OpenAI search, including groups with no authorized members. */
    openAIFixedGroups?: readonly ToolDiscovery['group'][];
  },
): IToolRegistry {
  const view = new ToolRegistry();
  const members = registry
    .getAllTools()
    .filter(
      (tool) =>
        !['tool_search', 'SearchIntegrationTools', 'CallIntegrationTool'].includes(tool.name),
    );
  for (const tool of members.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const group = tool.getToolType() === 'function' ? options.groupFor(tool) : undefined;
    if (options.mode === 'portable' && options.boundedToolNames.has(tool.name)) {
      continue;
    }
    view.registerTool(
      withToolDiscovery(
        tool,
        options.mode !== 'portable' && group ? { group } : undefined,
        options.boundedToolNames.has(tool.name),
      ),
    );
  }
  if (options.mode === 'portable') {
    if (options.boundedToolNames.size === 0) {
      return view;
    }
    const catalog = new ToolRegistry(
      members.map((tool) =>
        withToolDiscovery(
          tool,
          options.boundedToolNames.has(tool.name)
            ? {
                group: options.groupFor(tool) ?? {
                  name: 'integrations',
                  description: 'Connected apps.',
                },
              }
            : undefined,
        ),
      ),
    );
    const selector = new BoundedToolSelector(catalog, options.boundedToolNames);
    view.registerTool(new IntegrationSearchTool(selector, catalog));
    view.registerTool(new IntegrationCallTool(registry, selector));
  } else {
    const fixedGroups =
      options.mode === 'openai-client-search' ? options.openAIFixedGroups : undefined;
    if (!fixedGroups && !view.getAllTools().some((tool) => tool.discovery)) {
      return view;
    }
    const selector = new BoundedToolSelector(view, options.boundedToolNames);
    view.registerTool(
      options.mode === 'openai-client-search'
        ? new OpenAIClientToolSearchTool(
            view,
            fixedGroups || options.boundedToolNames.size > 0 ? selector : undefined,
            fixedGroups,
          )
        : new AnthropicClientToolSearchTool(
            view,
            options.boundedToolNames.size > 0 ? selector : undefined,
          ),
    );
  }
  return view;
}
