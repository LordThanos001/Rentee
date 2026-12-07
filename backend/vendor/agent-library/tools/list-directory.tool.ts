import { listDirectorySchema, type ListDirectoryToolArgs } from './file-read.definitions.ts';
import { ToolModel, type ToolExecuteResult, type ToolExecuteContext } from './tool-model.ts';
import type { AgentStorage } from '../storage/agent-storage.ts';
import { listDirectory } from './file-read.ts';
import { getAgentLogger } from '../types/logger.ts';

const COMPONENT_NAME = 'ListDirectory';

type ListDirectoryToolParams = {
  agentStorage: AgentStorage;
};

export class ListDirectoryTool extends ToolModel<ListDirectoryToolArgs> {
  #agentStorage: AgentStorage;

  constructor(params: ListDirectoryToolParams) {
    super({
      name: COMPONENT_NAME,
      description: `List files in agent storage. Defaults to the project source tree; use a branch prefix to list other storage areas.

Storage branches:
  - "source/" or "" — project source files (returns a directory tree)
  - "tool-results/" — stored tool results from this session
  - "logs/" — historical runtime log files
  - "files/" — user-uploaded files

Use this to explore project structure, find files, or discover what is stored in tool-results or logs.`,
      toolType: 'function',
      isStreaming: false,
      parametersSchema: listDirectorySchema,
    });
    this.#agentStorage = params.agentStorage;
  }

  getComponentName(): string {
    return COMPONENT_NAME;
  }

  async execute(
    input: ListDirectoryToolArgs,
    _ctx: ToolExecuteContext,
  ): Promise<ToolExecuteResult> {
    try {
      const result = await listDirectory(input, {
        storage: this.#agentStorage,
        limits: {},
        signal: _ctx.abortSignal,
      });
      if (result.error) {
        return { output: result.output, uiProps: { error: result.error } };
      }
      const { output, ...data } = result;
      return { output, uiProps: data };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      getAgentLogger().error('[ListDirectoryTool] error', { message });
      return {
        output: `Error listing directory: ${message}`,
        uiProps: { error: `Error listing directory: ${message}` },
      };
    }
  }
}
