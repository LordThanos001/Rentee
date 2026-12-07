import type { JSONObject } from '@ai-sdk/provider';
import type { ToolDiscovery } from '../../kernel/tooling.ts';
import type { ToolModel } from '../tool-model.ts';
import type { IToolRegistry } from '../tool-registry.ts';

/** What a client `tool_search` offers the model: the run's groups, their menu and its input schema. */
export interface DiscoveryMenu {
  groups: ReadonlyMap<string, ToolDiscovery['group']>;
  description: string;
  parameters: JSONObject;
}

/** The fixed menu if supplied, otherwise the represented groups in registry order. */
export function discoveryMenu(
  registry: IToolRegistry,
  bounded = false,
  fixedGroups?: readonly ToolDiscovery['group'][],
): DiscoveryMenu {
  const definitions =
    fixedGroups ??
    registry.getAllTools().flatMap((tool) => (tool.discovery ? [tool.discovery.group] : []));
  const groups = new Map(definitions.map((group) => [group.name, group]));
  const lines = [...groups.values()].map((group) => `${group.name}: ${group.description}`);
  const resultGuidance = fixedGroups
    ? '. An empty result can mean no authorized tools match or the matching definitions exceed the schema limit.'
    : '; empty results require a narrower query or a smaller schema.';
  return {
    groups,
    description: `Load specialist tools before using them. Select the namespaces needed for your task:\n${lines.join('\n')}${bounded ? `\nUse query or exact toolNames to narrow integration operations. At most five integration definitions and 10,000 estimated schema tokens load per result${resultGuidance}` : ''}`,
    parameters: {
      type: 'object',
      properties: {
        ...(bounded
          ? { query: { type: 'string' }, toolNames: { type: 'array', items: { type: 'string' } } }
          : {}),
        namespaces: {
          type: 'array',
          items: { type: 'string', ...(groups.size > 0 ? { enum: [...groups.keys()] } : {}) },
          minItems: 1,
        },
      },
      required: ['namespaces'],
      additionalProperties: false,
    },
  };
}

/** The registered members of the group named `name`, in registry order. */
export function groupMembers(registry: IToolRegistry, name: string): ToolModel[] {
  return registry.getAllTools().filter((tool) => tool.discovery?.group.name === name);
}
