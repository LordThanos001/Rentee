import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useIntl } from 'react-intl';
import { messages } from '../lib/localization/messages.ts';
import { ArrowUpRight, MessageCircle, Phone } from 'lucide-react';

import type { EmbedEntry } from '../../../vendor/agentplace-transport/application-types/assistant-embed.ts';
export type { EmbedEntry };

export interface EmbedControlsProps {
  entry: EmbedEntry;
  brandName: string;
  expanded: boolean;
  voiceActive: boolean;
  onOpen: () => void;
  onStartVoice: () => void;
  children: ReactNode;
}

/** Entry presentation changes without replacing the composer's draft or voice controls. */
export function EmbedControls({
  entry,
  brandName,
  expanded,
  voiceActive,
  onOpen,
  onStartVoice,
  children,
}: EmbedControlsProps) {
  const intl = useIntl();
  const dockRef = useRef<HTMLDivElement>(null);
  const showLauncher = !expanded && !voiceActive && entry !== 'input';
  useLayoutEffect(() => {
    if (dockRef.current) dockRef.current.inert = showLauncher;
  }, [showLauncher]);

  return (
    <div className="embed-controls" data-launcher={showLauncher} data-voice={voiceActive}>
      {showLauncher ? (
        <div className="embed-launcher-group">
          <button
            type="button"
            className="embed-launcher"
            onClick={entry === 'voice' ? onStartVoice : onOpen}
          >
            {entry === 'voice' ? (
              <Phone size={20} aria-hidden="true" />
            ) : (
              <MessageCircle size={20} aria-hidden="true" />
            )}
            <span>
              {entry === 'voice'
                ? intl.formatMessage(messages.embedTalkToAgent, { brandName })
                : intl.formatMessage(messages.embedAskAgent, { brandName })}
            </span>
          </button>
          {entry === 'compact' ? (
            <button
              type="button"
              className="embed-microphone-launcher"
              aria-label={intl.formatMessage(messages.embedTalkToAssistant)}
              onClick={onStartVoice}
            >
              <Phone size={20} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}
      <div ref={dockRef} className="embed-dock-slot" aria-hidden={showLauncher}>
        {!expanded && voiceActive ? (
          <button type="button" className="embed-reopen" onClick={onOpen}>
            {intl.formatMessage(messages.embedOpenChat)}{' '}
            <ArrowUpRight size={16} aria-hidden="true" />
          </button>
        ) : null}
        {children}
      </div>
    </div>
  );
}
