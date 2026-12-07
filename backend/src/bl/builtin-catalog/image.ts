import type { ComponentContract } from '../../../vendor/agentplace-a2ui/contract-schema.ts';

export const IMAGE: ComponentContract = {
  component: 'Image',
  purpose:
    'Shows a real source image or generated explanatory illustration with contextual exploration, without a visible heading or caption. Use only for image formats (PNG/JPG/WEBP/GIF/SVG); for non-image deliverables use FileDownload.',
  fallbackTemplate: imageFallback,
  props: {
    src: {
      type: 'string',
      required: true,
      description:
        '`agent-storage:private/<name>` / `agent-storage:common/<name>` (auto-resolved to a short-lived URL on the client), or a public `https://` URL.',
    },
    alt: {
      type: 'string',
      description: 'Accessible image description; not a visible caption or answer beside the image',
    },
  },
  publishes: {},
  actions: {},
};

function imageFallback(props: Record<string, unknown>): string {
  const alt = typeof props.alt === 'string' ? props.alt : '';
  const src = typeof props.src === 'string' ? props.src : '';
  return `![${alt}](${src})`;
}
