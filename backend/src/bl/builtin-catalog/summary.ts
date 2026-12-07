import type {
  ComponentContract,
  FallbackLocalization,
} from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { records, text } from '../../util/fallback-props.ts';
import {
  formatServerMessage,
  serverMessages,
} from '../../services/server-localization-messages.ts';

export const SUMMARY: ComponentContract = {
  component: 'Summary',
  purpose:
    'Displays a readable recap of known details or an actual outcome. Chat and voice are the normal way to supply corrections. Inline input is optional and off by default. Edits and optional requests attach to the main composer without sending or committing. Never set confirmed without a successful operation or an explicitly labeled test result.',
  fallbackTemplate: summaryFallback,
  props: {
    highlight: {
      type: 'string',
      description:
        'Explain what the visitor is reviewing before committing; replaced by confirmedHighlight in the confirmed state',
    },
    lines: {
      type: 'array',
      required: true,
      items: {
        key: {
          type: 'string',
          required: true,
          description: 'Stable line id for /summary/{key}; preserve for the same reviewed detail',
        },
        label: {
          type: 'string',
          required: true,
          description: 'Factual label identifying the detail',
        },
        value: {
          type: 'string',
          required: true,
          description:
            'Current known detail; visitor edits including a clear take precedence in the draft state',
        },
        caption: { type: 'string', description: 'Explain a relevant qualification of this detail' },
        editable: {
          type: 'boolean',
          description: 'Optional native input, default false. Prefer corrections in chat or voice.',
        },
      },
      description: 'The full commitment, line by line — nothing hidden',
    },
    request: {
      type: 'string',
      description:
        'Optional visitor utterance requesting the next action. Add to message stages it with the reviewed details. It does not submit here.',
    },
    status: {
      type: 'string',
      enum: ['draft', 'committing', 'confirmed', 'failed'],
      description:
        'Display state supplied by the agent; defaults to draft. Set confirmed only after the real action succeeds or for an explicitly labeled Test outcome. This component does not perform it.',
    },
    statusNote: {
      type: 'string',
      description: 'Shown when status=failed (e.g. a retryable conflict)',
    },
    footnote: {
      type: 'string',
      description: 'Relevant condition or consequence of the requested commitment',
    },
    confirmedHighlight: {
      type: 'string',
      description: 'Tell the visitor what was actually completed when status=confirmed',
    },
    confirmedMessage: {
      type: 'string',
      description: 'Explain the verified result and what it means for the visitor',
    },
  },
  // One key per line: a line with key "time" publishes to /summary/time.
  publishes: {
    '/summary/{key}': { valueType: 'string' },
  },
};

function summaryFallback(
  props: Record<string, unknown>,
  localization?: FallbackLocalization,
): string {
  const title =
    props.status === 'confirmed'
      ? text(props, 'confirmedHighlight', 'confirmedTitle')
      : text(props, 'highlight', 'title');
  const lines = records(props, 'lines').map((line) => {
    const label = typeof line.label === 'string' ? line.label : '';
    const value = typeof line.value === 'string' ? line.value : '';
    return `- ${label}: ${value}`;
  });
  const status = text(props, 'status');
  const statusValue = status
    ? formatServerMessage(localization, serverMessages.statusValue, { status })
    : '';
  const statusLine = statusValue
    ? `\n\n${formatServerMessage(localization, serverMessages.statusLine, {
        status: statusValue,
      })}`
    : '';
  const heading = title ? `## ${title}\n\n` : '';
  const message =
    props.status === 'confirmed' ? text(props, 'confirmedMessage', 'confirmedSubtitle') : '';
  return `${heading}${message ? `${message}\n\n` : ''}${lines.join('\n')}${statusLine}`;
}
