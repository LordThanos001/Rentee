import type { ComponentContract } from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { records, text } from '../../util/fallback-props.ts';

export const OPTION_GRID: ComponentContract = {
  component: 'OptionGrid',
  fallbackTemplate: optionGridFallback,
  purpose:
    'Explains a relevant shortlist through cards with optional images and prices. Clicking asks Tell me more by default. Optional attachment controls add objects to the normal message draft for any request, including comparison. Use selectable only for an explicit choice requested from the visitor.',
  props: {
    selectable: {
      type: 'boolean',
      description:
        'Default false. True makes card clicks stage a choice in the main composer instead of asking for explanation. A choice is not purchase consent.',
    },
    attachable: {
      type: 'boolean',
      description:
        'Show Add to message. Adds each object to the composer without sending. The visitor submits the combined request from the normal chat input.',
    },
    highlight: {
      type: 'string',
      description:
        'Optional thought from the reply that frames why these options matter to this visitor',
    },
    message: {
      type: 'string',
      description: "The assistant's explanation connecting these options to the conversation",
    },
    options: {
      type: 'array',
      required: true,
      items: {
        id: {
          type: 'string',
          required: true,
          description:
            'Stable option id included in the message draft; preserve for the same offering',
        },
        name: {
          type: 'string',
          required: true,
          description: 'Factual name identifying the option',
        },
        explanation: {
          type: 'string',
          description: 'Explain what matters about this option and why it may suit this visitor',
        },
        price: {
          type: 'string',
          description:
            'Display price, PRE-FORMATTED by the model (e.g. "from $80") — component never computes money',
        },
        priceCaption: {
          type: 'string',
          description:
            'Small prefix before the price (e.g. "from"); include suffixes such as "/mo" in price itself',
        },
        imageUrl: {
          type: 'string',
          description: 'Optional media image shown at the top of the card',
        },
        featured: {
          type: 'boolean',
          description: 'Mark a grounded recommendation. At most one per grid.',
        },
        meta: {
          type: 'string',
          description: 'Relevant factual qualification, e.g. duration ("45 min")',
        },
      },
      description: 'The offerings to choose from — never invented',
    },
  },
};

function optionGridFallback(props: Record<string, unknown>): string {
  const title = text(props, 'highlight', 'title');
  const lines = records(props, 'options').map((option) => {
    const name = typeof option.name === 'string' ? option.name : '';
    const price = typeof option.price === 'string' && option.price ? ` — ${option.price}` : '';
    const description = text(option, 'explanation', 'description')
      ? `: ${text(option, 'explanation', 'description')}`
      : '';
    return `**${name}**${price}${description}`;
  });
  return [title && `## ${title}`, text(props, 'message', 'subtitle'), lines.join('\n')]
    .filter(Boolean)
    .join('\n\n');
}
