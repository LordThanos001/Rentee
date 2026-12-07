import { text } from '../../util/fallback-props.ts';
import type {
  ComponentContract,
  FallbackLocalization,
} from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import {
  formatServerMessage,
  serverMessages,
} from '../../services/server-localization-messages.ts';

export const VIDEO: ComponentContract = {
  component: 'Video',
  purpose:
    'Plays a video with controls and an optional compact title. Use when motion helps explain the answer or the visitor requests a video; no prose explanation is rendered by this component.',
  fallbackTemplate: videoFallback,
  props: {
    src: { type: 'string', required: true, description: 'URL of the video' },
    highlight: {
      type: 'string',
      description: 'Optional thought explaining what this video helps the visitor understand',
    },
    poster: { type: 'string', description: 'URL for video poster' },
  },
  publishes: {},
  actions: {},
};

function videoFallback(
  props: Record<string, unknown>,
  localization?: FallbackLocalization,
): string {
  const highlight = text(props, 'highlight', 'title');
  const title = highlight
    ? formatServerMessage(localization, serverMessages.titledVideoLabel, {
        title: highlight,
      })
    : formatServerMessage(localization, serverMessages.videoLabel);
  const src = typeof props.src === 'string' ? props.src : '';
  return `[${title}](${src})`;
}
