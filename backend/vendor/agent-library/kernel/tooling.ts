export type ToolKind =
  | 'function'
  | 'web_search'
  | 'image_generation'
  | 'mcp'
  | 'code_execution'
  | 'tool_search';

export type ToolDiscovery = { group: { name: string; description: string } };

export type ToolDefinition = {
  name: string;
  description?: string;
  parameters: any;
  strict?: boolean;
  kind: ToolKind;
  discovery?: ToolDiscovery;
  /**
   * Ask the provider to stream this tool's input as the model writes it, without server-side
   * buffering or validation. Honoured on the Anthropic Messages protocol; ignored elsewhere.
   */
  eagerInputStreaming?: boolean;
  mcp?: {
    serverLabel: string;
    serverUrl: string;
    headers?: Record<string, string>;
  };
};

export type ToolCallContext = {
  callId: string;
  toolName: string;
  rawArgs: string;
  parsedArgs: unknown;
  metadata?: Record<string, unknown>;
};

export type RunnerContext<State = unknown> = {
  state: State;
  abortSignal?: AbortSignal;
  workflowName?: string;
  traceMetadata?: Record<string, string>;
};

export type ToolInvocationContext<State = unknown> = {
  runner: RunnerContext<State>;
  toolCall: ToolCallContext;
};
