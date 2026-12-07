import { useState, type FC } from 'react';
import { MessageSquarePlus } from 'lucide-react';
import { useIntl } from 'react-intl';
import { messages } from '../localization/messages.ts';

export interface AgentLogo {
  src: string;
  alt: string;
}

/** Optional brand mark plus a session-level action to start a separate chat. */
export const StageHeader: FC<{
  logo?: AgentLogo;
  onRestart: (intent: string) => void;
  disabled?: boolean;
}> = ({ logo, onRestart, disabled = false }) => {
  const intl = useIntl();
  const [failedSrc, setFailedSrc] = useState<string>();

  const startNewChat = () => {
    // Visitor sessions mint a fresh ID on a normal page load. Remove a
    // dashboard-pinned ID too, so this action always creates an independent chat.
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.delete('agent_session_id');
    window.location.assign(nextUrl.toString());
  };

  return (
    <header className="stage-header relative flex min-h-20 items-center justify-center px-4 pb-6 pt-logo-inset">
      {logo?.src && logo.src !== failedSrc ? (
        <button
          type="button"
          aria-label={intl.formatMessage(messages.brandStartOver, { brandName: logo.alt })}
          disabled={disabled}
          onClick={() => onRestart(intl.formatMessage(messages.startOver))}
          className="flex h-16 w-16 items-center justify-center overflow-hidden rounded-full border border-border bg-card p-3 transition-colors hover:border-primary hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-wait disabled:opacity-60"
        >
          <img
            key={logo.src}
            src={logo.src}
            alt={logo.alt}
            width={64}
            height={64}
            className="h-full w-full object-contain"
            onError={() => setFailedSrc(logo.src)}
          />
        </button>
      ) : null}
      <button
        type="button"
        onClick={startNewChat}
        className="absolute right-4 top-4 inline-flex min-h-10 items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-sm font-semibold text-foreground shadow-sm transition-colors hover:border-primary hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
        aria-label="Start a new chat"
        title="Start a new chat"
      >
        <MessageSquarePlus size={16} aria-hidden="true" />
        <span>New chat</span>
      </button>
    </header>
  );
};
