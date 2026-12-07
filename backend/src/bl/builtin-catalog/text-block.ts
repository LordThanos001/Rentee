import { text } from '../../util/fallback-props.ts';
/**
 * Prose can be a complete answer or accompany structured content in a surface.
 * Surface identity and composition are chosen by the caller, not this component.
 */
import type { ComponentContract } from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { isRecord } from '../../util/type-guards.ts';
import { settledArrayPrefix } from '../../../vendor/agentplace-a2ui/partial-input.ts';
import type { A2uiComponentNode } from '../../../vendor/agentplace-a2ui/types.ts';

function composeText(props: Record<string, unknown>): A2uiComponentNode[] {
  return [{ ...props, id: 'root', component: 'TextBlock' }];
}

function composePartialText(props: Record<string, unknown>): { nodes: A2uiComponentNode[] } {
  const ready: Record<string, unknown> = {};
  for (const key of ['highlight', 'message', 'title', 'subtitle', 'body']) {
    const value = props[key];
    if (typeof value === 'string') ready[key] = value;
  }
  const blocks = Array.isArray(props.blocks) ? props.blocks : [];
  const complete = settledArrayPrefix(
    blocks,
    (block) => isRecord(block) && typeof block.type === 'string',
  );
  const writing = blocks.at(-1);
  if (
    isRecord(writing) &&
    (writing.type === 'heading' || writing.type === 'text') &&
    typeof writing.text === 'string' &&
    writing.text.length > 0
  ) {
    complete.push({ type: writing.type, text: writing.text });
  }
  const readable = complete.filter((block) => {
    if (!isRecord(block)) return false;
    if (block.type === 'heading' || block.type === 'text')
      return typeof block.text === 'string' && block.text.length > 0;
    if (block.type === 'image')
      return (
        typeof block.imageUrl === 'string' &&
        block.imageUrl.length > 0 &&
        typeof block.imageAlt === 'string' &&
        block.imageAlt.length > 0
      );
    if (block.type === 'button')
      return (
        typeof block.label === 'string' &&
        block.label.length > 0 &&
        typeof block.intent === 'string' &&
        block.intent.length > 0
      );
    return false;
  });
  if (readable.length) ready.blocks = readable;
  return { nodes: Object.keys(ready).length ? composeText(ready) : [] };
}

export const TEXT_BLOCK: ComponentContract = {
  component: 'TextBlock',
  purpose:
    "Expresses the assistant's answer through Markdown prose and optional ordered " +
    'blocks (headings, text, images, suggested replies) composed freely. Use for ' +
    'a complete prose answer or the direct takeaway/explanation accompanying charts, tables ' +
    'or other structured evidence in a composed surface. Text is not restricted to fallback use. All fields optional.',
  props: {
    highlight: {
      type: 'string',
      description:
        'Optional thought from the reply to emphasize, such as a conclusion, recommendation or question.',
    },
    message: {
      type: 'string',
      description:
        'Optional complete prose answer, including its opening paragraph, shown before the blocks. ' +
        'Markdown supported (bold, lists, ' +
        "links, headings). Written in the agent's own first-person voice.",
    },
    blocks: {
      type: 'array',
      description:
        'Optional ordered content blocks rendered after `message`, in the exact order given. ' +
        'Mix freely: any number of headings, text passages, images, and buttons. ' +
        'Consecutive buttons sit side by side on one row.',
      items: {
        type: {
          type: 'string',
          required: true,
          enum: ['heading', 'text', 'image', 'button'],
          description:
            "Block kind: 'heading' = section heading; 'text' = markdown passage; " +
            "'image' = photo or generated illustration with optional caption; 'button' = suggested visitor reply that continues the conversation, not a transaction CTA.",
        },
        text: {
          type: 'string',
          description:
            "For 'heading': the heading line. For 'text': the markdown passage. " +
            'Ignored by other kinds.',
        },
        imageUrl: {
          type: 'string',
          description:
            "For 'image': a real source photo or generated illustration URL returned by a tool. Never invent URLs.",
        },
        imageAlt: { type: 'string', description: "For 'image': alt text." },
        caption: {
          type: 'string',
          description: "For 'image': optional caption line under the photo.",
        },
        label: { type: 'string', description: "For 'button': the button label." },
        intent: {
          type: 'string',
          description:
            "For 'button': the message sent when tapped, phrased as the visitor " +
            '(e.g. "I want to book a visit").',
        },
        kind: {
          type: 'string',
          enum: ['primary', 'secondary'],
          description: 'Legacy preference. Both kinds use the shared suggested-reply presentation.',
        },
      },
    },
  },
  publishes: {},
  actions: {},
  compose: composeText,
  composePartial: composePartialText,
  fallbackTemplate: (props) => {
    const parts: string[] = [];
    const highlight = text(props, 'highlight', 'title');
    const message = text(props, 'message', 'body');
    if (highlight) parts.push(`## ${highlight}`);
    if (!('message' in props) && text(props, 'subtitle')) parts.push(text(props, 'subtitle'));
    if (message) parts.push(message);
    const blocks = Array.isArray(props.blocks) ? props.blocks : [];
    for (const raw of blocks) {
      if (!isRecord(raw)) {
        continue;
      }
      const type = typeof raw.type === 'string' ? raw.type : '';
      if (type === 'heading' && typeof raw.text === 'string' && raw.text) {
        parts.push(`### ${raw.text}`);
      } else if (type === 'text' && typeof raw.text === 'string' && raw.text) {
        parts.push(raw.text);
      } else if (type === 'image' && typeof raw.imageUrl === 'string' && raw.imageUrl) {
        const alt = typeof raw.imageAlt === 'string' ? raw.imageAlt : '';
        parts.push(`![${alt}](${raw.imageUrl})`);
      } else if (type === 'button' && typeof raw.label === 'string' && raw.label) {
        parts.push(`→ ${raw.label}`);
      }
    }
    return parts.join('\n\n');
  },
};
