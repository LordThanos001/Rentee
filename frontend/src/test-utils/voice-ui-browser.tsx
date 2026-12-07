import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'react-intl';
import { observer } from 'mobx-react-lite';
import { AudioRecorderProvider } from '../app/lib/contexts/recorder.tsx';
import { MessagesStoreProvider } from '../app/lib/hooks/useMessagingStore.tsx';
import { MessagesStore } from '../app/lib/messaging/MessagesStore.ts';
import { MemoryStore } from '../app/lib/messaging/MemoryStore.ts';
import { NotificationStore } from '../app/lib/messaging/NotificationsStore.ts';
import {
  realtimeVoiceLevels,
  VoiceRealtimeSession,
} from '../app/lib/services/voice-realtime.service.ts';
import { StageDock } from '../app/lib/stage/StageDock.tsx';
import { resolveDockNarration } from '../app/lib/stage/dock-narration.ts';
import { createIntl } from 'react-intl';
import '../app/styles/light-theme-colors.css';
import '../app/styles/utilities.css';
import '../app/lib/stage/stage-effects.css';

const store = new MessagesStore({
  memoryStore: new MemoryStore(),
  notificationsStore: new NotificationStore(),
  presentation: '',
});
store.setVoiceEngine('realtime');
store.toggleSpeech();
store.toggleRecordingAudio(true);
const root = document.getElementById('root');
if (!root) throw new Error('Missing fixture root');
let resets = 0;
const mutations = new MutationObserver((records) => {
  resets += records.filter((record) => record.target instanceof HTMLCanvasElement).length;
});
mutations.observe(root, { subtree: true, attributes: true, attributeFilter: ['width', 'height'] });
const intl = createIntl({ locale: 'en', messages: {} });
const Dock = observer(() => {
  const narration = resolveDockNarration(
    {
      voiceActive: store.speechEnabled,
      voiceState: store.voiceState,
      voiceCaption: store.voiceCaption,
      voiceRunBusy: store.voiceRunBusy,
      runInFlight: store.voiceRunBusy,
      narration: '',
    },
    intl,
  );
  return (
    <StageDock
      onHeightChange={() => {}}
      ready
      voiceActive={store.speechEnabled}
      activity={<span>Activity</span>}
      narration={narration.text}
      narrationVariant={narration.variant}
      isUserRequestPending={store.voiceRunBusy}
      onSend={() => {}}
    />
  );
});
createRoot(root).render(
  <IntlProvider locale="en">
    <MessagesStoreProvider store={store}>
      <AudioRecorderProvider>
        <Dock />
      </AudioRecorderProvider>
    </MessagesStoreProvider>
  </IntlProvider>,
);
let captures = 0;
const tracks: MediaStreamTrack[] = [];
const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
navigator.mediaDevices.getUserMedia = async (constraints) => {
  captures++;
  const stream = await getUserMedia(constraints);
  tracks.push(...stream.getTracks());
  return stream;
};
const errors: string[] = [];
let closed = 0;
const session = new VoiceRealtimeSession({
  getAgentSessionId: () => 'voice-ui-recovery-test',
  getAttachmentLocale: () => ({ locale: 'en', source: 'navigator' }),
  screenSelection: null,
  onState: (state) => store.setVoiceState(state),
  onRunBusy: (busy) => store.setVoiceRunBusy(busy),
  onError: (message) => errors.push(message),
  onClose: () => {
    closed++;
  },
  onAssistantCaption: (text) => store.setVoiceCaption(text),
});
/** Measures the drawn curve while near-silent meter samples cross the speech gate. */
async function measureWaitingMotion() {
  const canvas = document.querySelector('canvas');
  const context = canvas?.getContext('2d');
  if (!canvas || !context) throw new Error('Missing waveform');
  const originalCurve = context.quadraticCurveTo;
  const originalStroke = context.stroke;
  const stroke = context.stroke.bind(context);
  let points: number[] = [];
  let previous: number[] = [];
  let frames = 0;
  let maxJump = 0;
  const before = resets;
  store.setVoiceRunBusy(true);
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Waveform stopped drawing')), 10_000);
      context.quadraticCurveTo = function (...args) {
        points.push(args[1], args[3]);
        originalCurve.apply(this, args);
      };
      context.stroke = function () {
        stroke();
        // The glow and the crisp line trace the same curve in each frame.
        if (frames > 10 && previous.length === points.length) {
          maxJump = Math.max(maxJump, ...points.map((y, i) => Math.abs(y - previous[i])));
        }
        previous = points;
        points = [];
        frames++;
        realtimeVoiceLevels.input = frames % 2 === 0 ? 0.002 : 0.003;
        if (frames === 120) {
          clearTimeout(timeout);
          resolve();
        }
      };
    });
    return { frames, maxJump, bitmapResets: resets - before, canvasRetained: canvas.isConnected };
  } finally {
    context.quadraticCurveTo = originalCurve;
    context.stroke = originalStroke;
    realtimeVoiceLevels.input = 0;
    store.setVoiceRunBusy(false);
  }
}

export const voiceUi = {
  measureWaitingMotion,
  connect: () => session.start(),
  mute: () => {
    store.setVoiceMuted(true);
    session.setMuted(true);
  },
  stop: () => session.stop(),
  update: (caption: string, working: boolean) => {
    store.setVoiceCaption(caption);
    store.setVoiceRunBusy(working);
  },
  stats: () => {
    const canvas = document.querySelector('canvas');
    const context = canvas?.getContext('2d');
    const pixels =
      context && canvas ? context.getImageData(0, 0, canvas.width, canvas.height).data : [];
    return {
      state: store.voiceState,
      muted: store.voiceMuted,
      captures,
      tracks: tracks.map((track) => track.readyState),
      errors: [...errors],
      closed,
      resets,
      canvases: document.querySelectorAll('canvas').length,
      painted: pixels.some((value, index) => index % 4 === 3 && value > 0),
      width: canvas?.width,
    };
  },
};
declare global {
  interface Window {
    voiceUi: typeof voiceUi;
  }
}
window.voiceUi = voiceUi;
