import {
  integrationToolDiscovery,
  modelProtocol,
  supportsClaudeToolReferences,
  type ToolPresentation,
  type IntegrationDiscoveryMode,
  type IToolRegistry,
  type ToolDiscovery,
} from '../agent/agent-library.ts';
import { MCPToolModel } from '../tools/impl/mcp-tool-model.ts';

/**
 * On routes with tool search, these definitions stay out of the model's context until the model
 * searches for a group by name. Group names are the namespaces the model sees; a description says
 * when to load the group.
 */
export const DISCOVERY_GROUPS = {
  research: {
    description: 'Search the web or run thorough multi-source research.',
    members: ['web_search', 'deep_research'],
  },
  delegation: {
    description:
      'Delegate focused work to a specialist: documents and files, code and calculations, or reading web pages.',
    members: ['Subagent'],
  },
  images: {
    description: 'Generate or edit images.',
    members: ['nanobanana'],
  },
  browsing: {
    description: 'Scrape web pages or work in a browser session.',
    members: ['firecrawl_scrape', 'firecrawl_session'],
  },
  agents: {
    description: "Find and call the owner's other agents.",
    members: ['useAgent'],
  },
  schedules: {
    description: 'Create, list, update or delete reminders and recurring tasks.',
    members: ['createSchedule', 'listSchedules', 'updateSchedule', 'deleteSchedule'],
  },
  speech: {
    description: 'Speak an answer aloud on a typed turn.',
    members: ['playVoiceAssistance'],
  },
} as const satisfies Record<string, { description: string; members: readonly string[] }>;

/** The default tools that stay in the opening request. */
export const EAGER_CORE = [
  'RenderSurface',
  'InspectSurface',
  'filesystem',
  'Grep',
  'SetSessionLocale',
  'persistToMemoryBank',
  'getCurrentTime',
  'manageRecords',
  'report_progress',
] as const;

const GROUP_OF: ReadonlyMap<string, ToolDiscovery['group']> = new Map(
  Object.entries(DISCOVERY_GROUPS).flatMap(([name, { description, members }]) =>
    members.map((member) => [member, { name, description }] as const),
  ),
);

/** Select discovery after the runner resolves the step's adapter and replay settings. */
export const presentRuntimeTools: ToolPresentation = ({ model, providerOptions, registry }) => {
  const protocol = modelProtocol(model.provider);
  let mode: IntegrationDiscoveryMode = 'portable';
  if (protocol === 'anthropic-messages' && supportsClaudeToolReferences(model.modelId)) {
    mode = 'anthropic-client-search';
  } else if (
    protocol === 'openai-responses' &&
    providerOptions?.openai?.store === false &&
    (model.provider === 'bedrock-mantle.responses' || model.modelId === 'gpt-5.5')
  ) {
    mode = 'openai-client-search';
  }
  return applyToolDiscovery(registry, mode);
};

export function applyToolDiscovery(
  registry: IToolRegistry,
  mode: IntegrationDiscoveryMode,
): IToolRegistry {
  return integrationToolDiscovery(registry, {
    mode,
    boundedToolNames: new Set(
      registry
        .getAllTools()
        .filter((tool) => tool instanceof MCPToolModel)
        .map((tool) => tool.name),
    ),
    groupFor: (tool) =>
      tool instanceof MCPToolModel
        ? {
            name: 'connected_apps',
            description: 'Authorized operations from connected external apps.',
          }
        : GROUP_OF.get(tool.name),
  });
}
