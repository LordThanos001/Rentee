import type { ToolPartState } from './content.ts';

/** Child activity carried by the parent tool's existing progress stream. */
export type SubagentActivity = {
  toolCallId: string;
  componentName: string;
  props: Record<string, unknown>;
  state: ToolPartState;
  toolName: string;
  input?: Record<string, unknown>;
};

export type SubagentProgress = {
  status?: 'running' | 'completed' | 'partial' | 'aborted' | 'error';
  subagentType?: string;
  title?: string;
  task?: string;
  toolCount?: number;
  lastToolName?: string;
  recentTools?: SubagentActivity[];
  error?: string;
};
