import { asSchema } from '@ai-sdk/provider-utils';
import { estimateTokens } from '../../util/token-estimation.ts';
import type { IToolRegistry } from '../tool-registry.ts';
import type { ToolModel } from '../tool-model.ts';

export const INTEGRATION_SEARCH_LIMITS = { maxTools: 5, maxTokens: 10_000 };

export async function definitionTokens(tool: ToolModel): Promise<number> {
  return estimateTokens({
    name: tool.name,
    description: tool.description,
    parameters: await asSchema(tool.getDefinition().parameters).jsonSchema,
  });
}

export type ToolSearchQuery = { query?: string; toolNames?: string[]; namespaces?: string[] };
export type ToolSelection = { tools: ToolModel[]; omitted: number; oversized: string[] };

/** Limits whole definitions across groups. The host supplies which tools require bounded search. */
export class BoundedToolSelector {
  readonly #registry: IToolRegistry;
  readonly #bounded: ReadonlySet<string>;
  readonly #maxTools: number;
  readonly #maxTokens: number;
  constructor(
    registry: IToolRegistry,
    bounded: ReadonlySet<string>,
    limits = INTEGRATION_SEARCH_LIMITS,
  ) {
    this.#registry = registry;
    this.#bounded = bounded;
    this.#maxTools = limits.maxTools;
    this.#maxTokens = limits.maxTokens;
  }

  async select(input: ToolSearchQuery): Promise<ToolSelection> {
    const terms = (input.query ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? [];
    const names = new Set(input.toolNames ?? []);
    const groups = input.namespaces ? new Set(input.namespaces) : undefined;
    const candidates: { tool: ToolModel; score: number }[] = [];
    for (const tool of this.#registry.getAllTools()) {
      if (!tool.discovery || (groups && !groups.has(tool.discovery.group.name))) continue;
      const bounded = this.#bounded.has(tool.name);
      const schema = bounded ? await asSchema(tool.getDefinition().parameters).jsonSchema : {};
      const text = `${tool.name} ${tool.description} ${JSON.stringify(schema)}`.toLowerCase();
      const exact = names.has(tool.name) || input.query?.toLowerCase() === tool.name.toLowerCase();
      const score = exact
        ? 1_000_000
        : terms.reduce((sum, term) => sum + (text.includes(term) ? 1 : 0), 0);
      if ((bounded || !groups) && (names.size > 0 || terms.length > 0) && score === 0) continue;
      candidates.push({ tool, score });
    }
    candidates.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name, 'en'));
    const tools: ToolModel[] = [];
    const oversized: string[] = [];
    let count = 0;
    let tokens = 0;
    for (const { tool } of candidates) {
      if (!this.#bounded.has(tool.name)) {
        tools.push(tool);
        continue;
      }
      const size = await definitionTokens(tool);
      if (size > this.#maxTokens) {
        oversized.push(tool.name);
        continue;
      }
      if (count >= this.#maxTools || tokens + size > this.#maxTokens) continue;
      tools.push(tool);
      tokens += size;
      count++;
    }
    return { tools, omitted: candidates.length - tools.length, oversized };
  }

  async canCall(tool: ToolModel): Promise<boolean> {
    return this.#bounded.has(tool.name) && (await definitionTokens(tool)) <= this.#maxTokens;
  }
}
