import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { observer } from 'mobx-react-lite';
import { X } from 'lucide-react';
import { useIntl } from 'react-intl';
import { useMessagingStore } from '../lib/hooks/useMessagingStore.tsx';
import { useVoiceToggle } from '../lib/hooks/useVoiceToggle.ts';
import { useMountedRef } from '../lib/hooks/useMountedRef.ts';
import { wsManager } from '../lib/services/websocket-manager.ts';
import { messages } from '../lib/localization/messages.ts';
import { StageLayout } from '../lib/stage/StageLayout.tsx';
import { StageDock, type StageDockProps } from '../lib/stage/StageDock.tsx';
import { StageVoice, type StageVoiceControls } from '../lib/stage/StageVoice.tsx';
import { useStageController } from '../lib/stage/useStageController.ts';
import { useStageAppearance } from '../lib/stage/useStageAppearance.ts';
import type { StageShellProps } from '../lib/stage/StageShell.tsx';
import type { SendMessagePropsT } from '../lib/types/messages.ts';
import type {
  EmbedEntry,
  EmbedReceipt,
  EmbedContext,
} from '../../../vendor/agentplace-transport/application-types/assistant-embed.ts';
import { EmbedControls } from './EmbedControls.tsx';
import { submitEmbeddedMessage } from './submit-message.ts';

export type EmbedActivation =
  | { kind: 'dormant' }
  | { kind: 'connecting' }
  | { kind: 'ready' }
  | { kind: 'error'; message: string };
export interface EmbeddedStageHandle {
  sendMessage: (text: string) => Promise<EmbedReceipt>;
  stopVoice: () => Promise<void>;
}
interface EmbeddedStageProps extends StageShellProps {
  brandName: string;
  entry: EmbedEntry;
  expanded: boolean;
  activation: EmbedActivation;
  websiteContext: EmbedContext | undefined;
  engage: (intent: 'open' | 'text' | 'voice') => Promise<void>;
  onOpen: () => void;
  onClose: () => void;
  onSettled: (expanded: boolean) => void;
  onHeightChange: (height: number) => void;
}

function EmbeddedDock({
  dock,
  entry,
  expanded,
  brandName,
  onOpen,
  onStartVoice,
  onHeightChange,
}: {
  dock: StageDockProps;
  entry: EmbedEntry;
  expanded: boolean;
  brandName: string;
  onOpen: () => void;
  onStartVoice: () => void;
  onHeightChange: (height: number) => void;
}) {
  const measure = dock.onHeightChange;
  const voiceActive = Boolean(dock.voiceActive);
  const measureDock = useCallback(
    (height: number) => {
      measure(height);
      if (!expanded && entry !== 'input' && !voiceActive) {
        onHeightChange(108);
      } else {
        onHeightChange(height + (!expanded && voiceActive ? 40 : 0));
      }
    },
    [measure, onHeightChange, expanded, entry, voiceActive],
  );
  return (
    <EmbedControls
      entry={entry}
      brandName={brandName}
      expanded={expanded}
      voiceActive={voiceActive}
      onOpen={onOpen}
      onStartVoice={onStartVoice}
    >
      <StageDock {...dock} onHeightChange={measureDock} onStartVoice={onStartVoice} />
    </EmbedControls>
  );
}

/** Embedded presentation owns activation and motion while reusing the persistent agent stage. */
export const EmbeddedStage = observer(
  forwardRef<EmbeddedStageHandle, EmbeddedStageProps>(function EmbeddedStage(
    {
      logo,
      appearance = 'light',
      placeholder,
      brandName,
      entry,
      expanded,
      activation,
      websiteContext,
      engage,
      onOpen,
      onClose,
      onSettled,
      onHeightChange,
    },
    ref,
  ) {
    useStageAppearance(appearance);
    const intl = useIntl();
    const store = useMessagingStore();
    const mounted = useMountedRef();
    const toggleVoice = useVoiceToggle();
    const voice = useRef<StageVoiceControls>(null);
    const workspace = useRef<HTMLDivElement>(null);
    const voiceAttempt = useRef(0);
    const voiceStart = useRef<Promise<void> | undefined>(undefined);
    const [failedLogo, setFailedLogo] = useState<string>();
    const [connectionStatus, setConnectionStatus] = useState(wsManager.status);
    useEffect(() => {
      const unsubscribe = wsManager.onStatusChange(setConnectionStatus);
      setConnectionStatus(wsManager.status);
      return unsubscribe;
    }, []);
    const submitMessage = (request: SendMessagePropsT) =>
      submitEmbeddedMessage(request, {
        websiteContext,
        engage,
        onOpen,
        sendMessage: store.sendMessage,
      });
    const stage = useStageController({
      connection: {
        isReady: activation.kind === 'ready',
        connectionStatus,
        initError: activation.kind === 'error',
      },
      canSubmit: true,
      submitMessage,
    });
    const closeActivity = stage.setActivityOpen;
    const voiceActive = stage.voiceActive;
    useLayoutEffect(() => {
      const current = workspace.current;
      if (!current) {
        return;
      }
      current.inert = !expanded;
      current.setAttribute('aria-hidden', String(!expanded));
      if (!expanded) {
        closeActivity(false);
        if (!voiceActive) {
          voiceAttempt.current++;
        }
      }
      let active = true;
      void Promise.allSettled(current.getAnimations().map((animation) => animation.finished)).then(
        () => {
          if (active) {
            onSettled(expanded);
          }
        },
      );
      return () => {
        active = false;
      };
    }, [expanded, onSettled, closeActivity, voiceActive]);

    useImperativeHandle(ref, () => ({
      sendMessage: (text) =>
        new Promise((resolve, reject) => stage.sendMessage(text, undefined, [], resolve, reject)),
      stopVoice: async () => {
        voiceAttempt.current++;
        await voice.current?.stop();
      },
    }));
    const startVoice = () => {
      if (voiceStart.current) {
        return;
      }
      const attempt = ++voiceAttempt.current;
      onOpen();
      store.setVoiceState('connecting');
      const request = engage('voice');
      voiceStart.current = request;
      void request
        .then(() => {
          if (
            mounted.current &&
            attempt === voiceAttempt.current &&
            store.voiceState === 'connecting'
          ) {
            toggleVoice();
          }
        })
        .catch(() => {
          if (mounted.current && attempt === voiceAttempt.current) {
            store.setVoiceState('idle');
          }
        })
        .finally(() => {
          if (voiceStart.current === request) {
            voiceStart.current = undefined;
          }
        });
    };
    const dormant = activation.kind === 'dormant';
    return (
      <div className="stage-frame" data-embed data-expanded={expanded}>
        <StageLayout
          stage={stage}
          placeholder={placeholder}
          workspaceRef={workspace}
          canvasNotice={
            activation.kind === 'error' ? (
              <div className="embed-startup-error" role="alert">
                <p>{intl.formatMessage(messages.embedConnectionFailed)}</p>
                <button type="button" onClick={() => window.location.reload()}>
                  {intl.formatMessage(messages.retry)}
                </button>
              </div>
            ) : null
          }
          header={
            <header className="embed-canvas-header">
              {logo && failedLogo !== logo.src ? (
                <img
                  src={logo.src}
                  alt={logo.alt}
                  className="embed-brand-logo"
                  onError={() => setFailedLogo(logo.src)}
                />
              ) : (
                <span className="embed-brand">{brandName}</span>
              )}
            </header>
          }
          renderDock={(dock) => (
            <EmbeddedDock
              dock={{
                ...dock,
                ready: dormant || dock.ready,
                activity: dormant ? null : dock.activity,
              }}
              entry={entry}
              expanded={expanded}
              brandName={brandName}
              onOpen={onOpen}
              onStartVoice={startVoice}
              onHeightChange={onHeightChange}
            />
          )}
        >
          <StageVoice
            controlsRef={voice}
            screenSelection={expanded ? stage.voiceScreenSelection : null}
            websiteContext={websiteContext}
            onRecord={stage.sendAudio}
          />
          <button
            type="button"
            className="embed-close"
            aria-label={intl.formatMessage(messages.embedCloseChat)}
            hidden={!expanded}
            onClick={onClose}
          >
            <X size={26} strokeWidth={2} aria-hidden="true" />
          </button>
        </StageLayout>
      </div>
    );
  }),
);
