import type { ComponentContract } from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { records, text } from '../../util/fallback-props.ts';

function stepMarker(state: string): string {
  if (state === 'done') {
    return '[x]';
  }
  if (state === 'active') {
    return '[>]';
  }
  return '[ ]';
}

function stepsFallback(props: Record<string, unknown>): string {
  const title = text(props, 'highlight', 'title');
  const lines: string[] = [];
  if (title) {
    lines.push(`### ${title}`);
  }
  for (const step of records(props, 'steps')) {
    const label = typeof step.label === 'string' ? step.label : '';
    const state = typeof step.state === 'string' ? step.state : 'pending';
    lines.push(`${stepMarker(state)} ${label}`);
    const explanation = text(step, 'explanation', 'caption');
    if (explanation) lines.push(explanation);
  }
  return lines.filter(Boolean).join('\n');
}

export const STEPS: ComponentContract = {
  component: 'Steps',
  purpose:
    'Explains a sequence of process steps and their supplied status. Clicking explores a step without advancing or completing it. Can answer a progress question or accompany guidance; it does not track execution automatically.',
  fallbackTemplate: stepsFallback,
  props: {
    highlight: {
      type: 'string',
      description: 'Optional thought explaining the process or its relevance to the visitor',
    },
    steps: {
      type: 'array',
      required: true,
      items: {
        label: {
          type: 'string',
          required: true,
          description: 'Emphasized step name or concise action',
        },
        explanation: {
          type: 'string',
          description: 'Explain what happens in this step and why it matters',
        },
        state: {
          type: 'string',
          required: true,
          enum: ['pending', 'active', 'done'],
          description: 'Actual step status: not started, in progress or completed',
        },
      },
      description: 'Steps in order',
    },
  },
  publishes: {},
  actions: {},
};
