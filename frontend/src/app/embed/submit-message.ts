import type { SendMessagePropsT } from '../lib/types/messages.ts';
import type { EmbedContext } from '../../../vendor/agentplace-transport/application-types/assistant-embed.ts';

/** Explicit text opens the canvas; ongoing recorded voice leaves its presentation unchanged. */
export function submitEmbeddedMessage(
  request: SendMessagePropsT,
  {
    websiteContext,
    engage,
    onOpen,
    sendMessage,
  }: {
    websiteContext: EmbedContext | undefined;
    engage: (intent: 'text' | 'voice') => Promise<void>;
    onOpen: () => void;
    sendMessage: (request: SendMessagePropsT) => Promise<void>;
  },
): Promise<void> {
  // Snapshot before startup so later host context cannot rewrite this request.
  const metadata = { ...request.metadata, websiteContext };
  const intent = request.audio === undefined ? 'text' : 'voice';
  if (intent === 'text') {
    onOpen();
  }
  return engage(intent).then(() => sendMessage({ ...request, metadata }));
}
