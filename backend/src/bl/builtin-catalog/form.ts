import type { ComponentContract } from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { records, text } from '../../util/fallback-props.ts';
import { isRecord } from '../../util/type-guards.ts';

export const FORM: ComponentContract = {
  component: 'Form',
  purpose:
    'Displays a small collection of details with optional native input and autofill. Chat and voice are the primary input. Use a readable Summary for known details; use Form only when native autofill or a precise field helps. Edits update visible details inside the main message composer without changing typed text. The component shows a short hint that the visitor can also write or speak these details. The visitor sends there with optional free text, even when incomplete. There is no separate Submit and entering data does not request a transaction.',
  fallbackTemplate: formFallback,
  props: {
    highlight: {
      type: 'string',
      description:
        "Optional request explaining what information would help complete the visitor's task",
    },
    message: {
      type: 'string',
      description:
        'Ask naturally for the useful missing information or explain why it helps. Do not repeat the component hint about chat and voice.',
    },
    fields: {
      type: 'array',
      required: true,
      items: {
        id: {
          type: 'string',
          required: true,
          description: 'Stable field id for /form/{id}; preserve when reusing the same input',
        },
        label: { type: 'string', required: true, description: 'Field label' },
        kind: {
          type: 'string',
          required: true,
          enum: ['text', 'email', 'phone', 'choice', 'note'],
          description: 'Input kind; choice requires options',
        },
        options: {
          type: 'array',
          items: {
            value: {
              type: 'string',
              required: true,
              stream: 'settled',
              description:
                'Stable submitted value; preserve when translating or reordering. For historical string options, keep that string as the value.',
            },
            label: {
              type: 'string',
              required: true,
              description: 'Visitor-facing option label in the committed session language',
            },
          },
          description: 'For kind=choice: options with distinct stable values and localized labels',
        },
        value: {
          type: 'string',
          description: 'Prefill used only when /form/{id} has no saved value',
        },
        prefilled: { type: 'boolean', description: 'Shows the "pre-filled" tag on the field' },
        autoComplete: {
          type: 'string',
          description:
            'Native autocomplete token when appropriate, such as name, given-name, email, tel or street-address. Preserve stable field identities.',
        },
        errors: {
          type: 'array',
          items: { type: 'string', description: 'Validation note' },
          description:
            'Validation notes the AGENT already computed — the component only displays them, it never validates',
        },
      },
      description: 'Agent-composed field list',
    },
    draftLabel: {
      type: 'string',
      description:
        'Short name for the field group attached to the visitor message, such as Contact details. Not a submission command.',
    },
    columns: {
      type: 'string',
      enum: ['1', '2'],
      description:
        'Maximum field columns; defaults to 2, collapses to 1 in narrow containers. Note fields span the full row.',
    },
  },
  // One key per field id: a field with id "email" publishes to /form/email.
  publishes: {
    '/form/{fieldId}': { valueType: 'string' },
  },
  validateProps: validateChoiceOptions,
};

function validateChoiceOptions(props: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const field of records(props, 'fields')) {
    if (field.kind !== 'choice') {
      continue;
    }
    const options = field.options;
    if (!Array.isArray(options) || options.length === 0) {
      problems.push(`Choice field ${String(field.id)} needs selectable options.`);
      continue;
    }
    const values = new Set<string>();
    for (const option of options) {
      if (
        !isRecord(option) ||
        typeof option.value !== 'string' ||
        !option.value.trim() ||
        typeof option.label !== 'string' ||
        !option.label.trim()
      ) {
        problems.push(
          `Choice field ${String(field.id)} needs options with nonempty value and label.`,
        );
        continue;
      }
      if (values.has(option.value)) {
        problems.push(`Choice field ${String(field.id)} needs unique option values.`);
      }
      values.add(option.value);
    }
  }
  return problems;
}

function formFallback(props: Record<string, unknown>): string {
  const title = text(props, 'highlight', 'title');
  const lines = records(props, 'fields').map((field) => {
    const label = typeof field.label === 'string' ? field.label : '';
    const value = typeof field.value === 'string' ? field.value : '';
    const selected = records(field, 'options').find((option) => option.value === value);
    const displayValue = typeof selected?.label === 'string' ? selected.label : value;
    return `- ${label}: ${displayValue}`;
  });
  const heading = title ? `## ${title}\n\n` : '';
  const message = text(props, 'message', 'subtitle');
  return `${heading}${message ? `${message}\n\n` : ''}${lines.join('\n')}`;
}
