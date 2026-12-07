import { createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { reaction } from 'mobx';
import { Toaster, toast } from 'sonner';
import { EmbedPeer } from '../../../vendor/agentplace-transport/adapters/EmbedPeer.ts';
import {
  EMBED_CHANNEL,
  EMBED_PROTOCOL,
  isEmbedRecord,
} from '../../../vendor/agentplace-transport/application-types/assistant-embed.ts';
import type {
  EmbedCommand,
  EmbedContext,
  EmbedEntry,
  EmbedReceipt,
  EmbedVoiceState,
} from '../../../vendor/agentplace-transport/application-types/assistant-embed.ts';
import { buildContainer } from '../container.ts';
import type { Container } from '../container.ts';
import { AgentAuth } from '../lib/agent-auth.ts';
import { AppRoot } from '../lib/components/AppRoot.tsx';
import { EmbeddedStage, type EmbeddedStageHandle, type EmbedActivation } from './EmbeddedStage.tsx';
import { LocalizationProvider } from '../lib/localization/LocalizationProvider.tsx';
import { wsManager } from '../lib/services/websocket-manager.ts';
import { SITE_CONFIG } from '../agent/site-config.ts';
import '../index.css';
import './embed.css';

const query = new URLSearchParams(location.search);
const parentOrigin = query.get('parentOrigin');
const instance = query.get('instance');
if (
  !parentOrigin ||
  new URL(parentOrigin).origin !== parentOrigin ||
  !instance ||
  parent === window ||
  parentOrigin === location.origin
) {
  throw new Error('Open this assistant from its website installation');
}
const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Missing assistant root');
}
const element = rootElement;
document.documentElement.classList.add('agentplace-embedded');
const root = createRoot(element);
let peer: EmbedPeer | undefined;
let container: Container | undefined;
let entry: EmbedEntry = 'input';
let expanded = false;
let activation: EmbedActivation = { kind: 'dormant' };
let websiteContext: EmbedContext | undefined;
const stage = createRef<EmbeddedStageHandle>();
let destroyed = false;
let generation = 0;
let preparation: Promise<void> | undefined;
let initialization: Promise<void> | undefined;
let disposeVoice: (() => void) | undefined;
let disposeSessionJoined: (() => void) | undefined;
let disposeNotifications: (() => void) | undefined;
let motion:
  | {
      expanded: boolean;
      promise: Promise<void>;
      resolve: () => void;
      reject: (error: Error) => void;
    }
  | undefined;

function render() {
  const current = container;
  if (!current || destroyed) {
    return;
  }
  root.render(
    <LocalizationProvider store={current.localizationStore}>
      <AppRoot container={current}>
        <Toaster />
        <div
          onKeyDown={(event) => {
            if (!expanded) {
              return;
            }
            if (
              event.key === 'Escape' &&
              !event.defaultPrevented &&
              !document.querySelector('dialog[open], [role="dialog"][data-state="open"]')
            ) {
              event.preventDefault();
              onClose();
            }
            if (event.key !== 'Tab') {
              return;
            }
            const controls = [
              ...element.querySelectorAll<HTMLElement>(
                'button:not(:disabled), textarea, input:not([type="file"]), a[href], select',
              ),
            ].filter(
              (control) => control.getClientRects().length > 0 && !control.closest('[inert]'),
            );
            const first = controls.at(0);
            const last = controls.at(-1);
            if (event.shiftKey && document.activeElement === first) {
              event.preventDefault();
              last?.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault();
              first?.focus();
            }
          }}
        >
          <EmbeddedStage
            ref={stage}
            logo={SITE_CONFIG.logo}
            appearance={SITE_CONFIG.appearance}
            placeholder={SITE_CONFIG.placeholder}
            brandName={SITE_CONFIG.brandName}
            entry={entry}
            expanded={expanded}
            activation={activation}
            websiteContext={websiteContext}
            engage={engage}
            onOpen={onOpen}
            onClose={onClose}
            onSettled={onSettled}
            onHeightChange={onHeightChange}
          />
        </div>
      </AppRoot>
    </LocalizationProvider>,
  );
}

function onOpen() {
  peer?.emit({ type: 'open' });
}
function onClose() {
  peer?.emit({ type: 'close' });
}
function onHeightChange(height: number) {
  peer?.emit({ type: 'height', height });
}
function onSettled(value: boolean) {
  if (motion?.expanded !== value) {
    return;
  }
  if (!value) {
    peer?.emit({ type: 'collapsed' });
  } else {
    peer?.emit({ type: 'expanded' });
  }
  motion.resolve();
  motion = undefined;
  const target = value
    ? element.querySelector<HTMLElement>('.embed-close')
    : element.querySelector<HTMLElement>('.embed-launcher, .embed-reopen, .stage-omnibox textarea');
  target?.focus({ preventScroll: true });
}
function present(value: boolean): Promise<void> {
  if (expanded === value) {
    return motion?.promise ?? Promise.resolve();
  }
  if (motion) {
    motion.reject(new Error('Presentation change was superseded'));
    motion = undefined;
  }
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  motion = { expanded: value, promise, resolve, reject };
  expanded = value;
  flushSync(render);
  return promise;
}

function prepare(current: Container): Promise<void> {
  const started = generation;
  preparation ??= (async () => {
    await wsManager.connect();
    if (destroyed || started !== generation) {
      throw new Error('Assistant was closed during startup');
    }
    await current.settingsStore.load();
    if (destroyed || started !== generation) {
      throw new Error('Assistant was closed during startup');
    }
    if (current.settingsStore.error) {
      throw new Error(current.settingsStore.error);
    }
  })().catch((error: unknown) => {
    preparation = undefined;
    throw error;
  });
  return preparation;
}

async function engage(intent: 'open' | 'text' | 'voice'): Promise<void> {
  if (destroyed || !container) {
    throw new Error('Assistant is unavailable');
  }
  const current = container;
  const started = generation;
  if (!initialization) {
    activation = { kind: 'connecting' };
    render();
  }
  initialization ??= (async () => {
    await prepare(current);
    await current.messagesStore.initializeSession({ welcome: intent === 'open' });
    if (destroyed || started !== generation) {
      throw new Error('Assistant was closed during startup');
    }
    activation = { kind: 'ready' };
    render();
  })();
  try {
    await initialization;
  } catch (error: unknown) {
    if (!destroyed) {
      initialization = undefined;
      activation = { kind: 'error', message: 'Unable to connect to the agent. Please try again.' };
      if (intent === 'voice')
        peer?.emit({ type: 'voice', active: false, muted: false, state: 'failed' });
      render();
    }
    throw error;
  }
}

async function handle(command: EmbedCommand): Promise<EmbedReceipt | undefined> {
  if (destroyed) {
    throw new Error('Assistant has been destroyed');
  }
  if (command.type === 'initialize') {
    if (container) {
      throw new Error('Assistant is already initialized');
    }
    entry = command.entry;
    await AgentAuth.init({ agentSessionId: command.sessionId });
    container = await buildContainer({
      connect: false,
      getRequestMetadata: () => (websiteContext === undefined ? {} : { websiteContext }),
    });
    if (destroyed) {
      throw new Error('Assistant has been destroyed');
    }
    disposeSessionJoined = wsManager.onSessionJoined(() => {
      const sessionId = AgentAuth.agentSessionId;
      if (sessionId) peer?.emit({ type: 'session', sessionId });
    });
    const store = container.messagesStore;
    disposeVoice = reaction(
      (): { active: boolean; muted: boolean; state: EmbedVoiceState } => {
        let state: EmbedVoiceState = 'inactive';
        if (store.voiceState === 'connecting') state = 'connecting';
        else if (store.speechEnabled) state = 'active';
        return { active: store.speechEnabled, muted: store.voiceMuted, state };
      },
      (voice) => peer?.emit({ type: 'voice', ...voice }),
    );
    disposeNotifications = reaction(
      () => [...store.notificationsStore.notifications],
      (notifications) => {
        for (const notification of notifications) {
          if (notification.type === 'error') {
            toast.error(notification.message);
            if (notification.source === 'voice')
              peer?.emit({ type: 'voice', active: false, muted: false, state: 'failed' });
            peer?.emit({ type: 'error', message: notification.message });
          } else {
            toast(notification.message);
          }
          notification.remove();
        }
      },
    );
    flushSync(render);
    // Prepare transport and settings without requesting a turn or starting media.
    void prepare(container).catch(() => {});
    peer?.emit({ type: 'session', sessionId: command.sessionId });
    return;
  }
  const current = container;
  if (!current) {
    throw new Error('Assistant is not initialized');
  }
  switch (command.type) {
    case 'open': {
      const presentation = present(true);
      // Opening is complete independently of connection and model work.
      void engage('open').catch((error: unknown) =>
        peer?.emit({
          type: 'error',
          message: error instanceof Error ? error.message : 'Unable to connect to the agent',
        }),
      );
      await presentation;
      return;
    }
    case 'close':
      if (current.messagesStore.voiceState === 'connecting') {
        await stage.current?.stopVoice();
      }
      await present(false);
      return;
    case 'sendMessage': {
      void present(true).catch(() => {});
      const currentStage = stage.current;
      if (!currentStage) throw new Error('Assistant composer is not ready');
      return currentStage.sendMessage(command.text);
    }
    case 'setContext':
      websiteContext = command.context;
      flushSync(render);
      return;
    case 'stopVoice':
      await stage.current?.stopVoice();
      return;
    case 'destroy':
      await stage.current?.stopVoice();
      dispose();
      return;
  }
}

function dispose() {
  if (destroyed) {
    return;
  }
  destroyed = true;
  generation++;
  disposeVoice?.();
  disposeNotifications?.();
  disposeSessionJoined?.();
  motion?.reject(new Error('Assistant has been destroyed'));
  motion = undefined;
  root.unmount();
  wsManager.disconnect();
  window.removeEventListener('message', handshake);
}
function handshake(event: MessageEvent<unknown>) {
  if (
    peer ||
    event.origin !== parentOrigin ||
    event.source !== parent ||
    !isEmbedRecord(event.data) ||
    event.data.channel !== EMBED_CHANNEL ||
    event.data.version !== EMBED_PROTOCOL ||
    event.data.instance !== instance ||
    event.ports.length !== 1
  ) {
    return;
  }
  peer = new EmbedPeer(event.ports[0], { handle, onEvent: () => {} });
}
window.addEventListener('message', handshake);
window.addEventListener('pagehide', () => {
  dispose();
  peer?.destroy();
});
const announce = () =>
  parent.postMessage({ channel: EMBED_CHANNEL, version: EMBED_PROTOCOL, instance }, parentOrigin);
if (document.readyState === 'complete') {
  announce();
} else {
  window.addEventListener('load', announce, { once: true });
}
