import { grepSchema, type GrepArgs } from './file-read.definitions.ts';
import { ToolModel, type ToolExecuteResult, type ToolExecuteContext } from './tool-model.ts';
import type { AgentStorage } from '../storage/agent-storage.ts';
import { grepFiles } from './file-read.ts';
export { formatGroupedMatches } from './file-read.ts';
import { getAgentLogger } from '../types/logger.ts';
const COMPONENT_NAME = 'Grep';

export class GrepTool extends ToolModel<GrepArgs> {
  #agentStorage: AgentStorage;

  constructor({
    agentStorage,
    description,
  }: {
    agentStorage: AgentStorage;
    /** Overrides the branch-agnostic default; consumers name their own branches. */
    description?: string;
  }) {
    super({
      name: COMPONENT_NAME,
      description:
        description ??
        'Search for text patterns across agent storage using regex (grep). ' +
          'Use the "path" parameter to scope the search to a branch or directory; ' +
          'omit it to search all searchable branches at once. ' +
          'Long lines are returned as a bounded excerpt, matches and context alike. ' +
          'Supports case-insensitive search, file glob filters, context lines, and files-only mode.',
      toolType: 'function',
      isStreaming: false,
      parametersSchema: grepSchema,
    });
    this.#agentStorage = agentStorage;
  }

  getComponentName(): string {
    return COMPONENT_NAME;
  }

  async execute(input: GrepArgs, ctx: ToolExecuteContext): Promise<ToolExecuteResult> {
    const signal = ctx.abortSignal ?? ctx.runner.abortSignal;
    try {
      const result = await grepFiles(input, { storage: this.#agentStorage, limits: {}, signal });
      return {
        output: result.output,
        uiProps: { totalMatches: result.results.length, coverage: result.coverage },
      };
    } catch (error) {
      if (signal?.aborted) {
        return {
          output: 'Search canceled by user.',
          uiProps: { error: 'Canceled', isLoading: false },
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      getAgentLogger().error(`[GrepTool] Search failed: ${message}`);
      return { output: `Search failed: ${message}`, uiProps: { error: 'Search failed' } };
    }
  }
}
