import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import type { MemoryEntry } from '../../../../../shared/ws-protocol.ts';
import type {
  BrowserLiveMediaEvents,
  LiveBrowserTranscript,
} from '../../../../vendor/agentplace-voice/browser-live-media.ts';
import { resetVoiceGreetingLedgerForTests } from './voice-greeting-ledger.ts';

class Media {
  static instances: Media[] = [];
  readonly events: BrowserLiveMediaEvents;
  offers = 0;
  activations = 0;
  stops = 0;
  stopRelease: Promise<void> | undefined;
  disconnects = 0;
  muted = false;
  inputLevel = 0;
  outputLevel = 0;
  constructor(events: BrowserLiveMediaEvents) {
    this.events = events;
    Media.instances.push(this);
  }
  async createOffer() {
    this.offers++;
    return 'v=0';
  }
  async acceptAnswer() {}
  activate() {
    this.activations++;
  }
  setMuted(muted: boolean) {
    this.muted = muted;
  }
  disconnect() {
    this.disconnects++;
  }
  stop() {
    this.stops++;
    return this.stopRelease;
  }
  transcript(delta: string, startMs: number, endMs: number, sessionId = 'provider') {
    const fragment: LiveBrowserTranscript = {
      delta,
      startMs,
      endMs,
      sessionId,
      eventId: `${sessionId}:${startMs}`,
      speaker: 'assistant',
    };
    this.events.transcript(fragment);
  }
}
mock.module('../agent-auth.ts', { namedExports: { AgentAuth: { agentSessionId: 'session' } } });
mock.module('../../../../vendor/agentplace-voice/browser-live-media.ts', {
  namedExports: { BrowserLiveMedia: Media },
});
const { VoiceRealtimeSession, VoiceRealtimeAudio, base64ToFloat32 } = await import(
  './voice-realtime.service.ts'
);

class Socket extends EventTarget {
  static OPEN = 1;
  static CLOSING = 2;
  static instances: Socket[] = [];
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  constructor(_url: string) {
    super();
    Socket.instances.push(this);
    queueMicrotask(() => this.dispatchEvent(new Event('open')));
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
  receive(event: Record<string, unknown>) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
  }
}
function environment() {
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    WebSocket: Socket,
    location: { protocol: 'https:', host: 'agent.example' },
    window: { location: { search: '' } },
    requestAnimationFrame: (): number => 1,
    cancelAnimationFrame: () => {},
  })) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  Socket.instances = [];
  Media.instances = [];
  resetVoiceGreetingLedgerForTests();
  return () => {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    resetVoiceGreetingLedgerForTests();
  };
}
async function turn() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}
async function prepare(socket: Socket) {
  socket.receive({ type: 'voice.context_ready', protocol: 'live', transport: 'webrtc' });
  await turn();
  assert.ok(socket.sent.some((event) => event['type'] === 'voice.webrtc.offer'));
  socket.receive({ type: 'voice.webrtc.answer', sessionId: 'provider', sdp: 'answer' });
  await turn();
}
const options = {
  getAgentSessionId: () => 'session',
  getAttachmentLocale: () => ({ locale: 'en', source: 'navigator' as const }),
  screenSelection: null,
};

it('forwards accepted response identity separately from ordinary voice busy updates', async () => {
  const restore = environment();
  const events: Array<{ busy: boolean; responseId: string | undefined }> = [];
  const session = new VoiceRealtimeSession({
    ...options,
    onRunBusy: (busy, responseId) => events.push({ busy, responseId }),
  });
  try {
    const started = session.start();
    await turn();
    const socket = Socket.instances.at(-1)!;
    await prepare(socket);
    socket.receive({ type: 'voice.active' });
    await started;
    socket.receive({ type: 'voice.run', busy: true, responseId: 'queued-response' });
    socket.receive({ type: 'voice.run', busy: true });
    socket.receive({ type: 'voice.run', busy: false });
    socket.receive({ type: 'voice.run', busy: true, responseId: 42 });
    assert.deepEqual(events, [
      { busy: true, responseId: 'queued-response' },
      { busy: true, responseId: undefined },
      { busy: false, responseId: undefined },
      { busy: true, responseId: undefined },
    ]);
  } finally {
    session.stop();
    restore();
  }
});

it('greets once and enables native capture only after the host activates', async () => {
  const restore = environment();
  try {
    for (const greet of [true, false]) {
      const session = new VoiceRealtimeSession(options);
      try {
        const started = session.start();
        await turn();
        const socket = Socket.instances.at(-1)!;
        await prepare(socket);
        const media = Media.instances.at(-1)!;
        assert.equal(media.activations, 0);
        assert.equal(
          socket.sent.find((event) => event['type'] === 'voice.activate')?.['greet'],
          greet,
        );
        socket.receive({ type: 'voice.active' });
        await started;
        assert.equal(media.activations, 1);
      } finally {
        await session.stop();
      }
    }
  } finally {
    restore();
  }
});

it('listens after native activation even when the requested greeting stays silent', async (t) => {
  const restore = environment();
  const states: string[] = [];
  let frame: FrameRequestCallback | undefined;
  t.mock.method(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  const session = new VoiceRealtimeSession({
    ...options,
    onState: (state) => states.push(state),
  });
  try {
    const started = session.start();
    await turn();
    const socket = Socket.instances[0];
    await prepare(socket);
    assert.equal(socket.sent.find((event) => event['type'] === 'voice.activate')?.['greet'], true);
    socket.receive({ type: 'voice.active' });
    await started;
    assert.deepEqual(states, ['connecting', 'listening']);

    assert.ok(frame);
    frame(0);
    frame(30_000);
    assert.equal(states.at(-1), 'listening');

    const media = Media.instances[0];
    media.transcript('Hello', 30_000, 30_500);
    frame(30_500);
    assert.equal(states.at(-1), 'listening');
    media.outputLevel = 0.1;
    frame(30_600);
    assert.equal(states.at(-1), 'speaking');
    media.outputLevel = 0;
    frame(31_000);
    assert.equal(states.at(-1), 'listening');
  } finally {
    await session.stop();
    restore();
  }
});

it('preserves the legacy greeting wait until a caller speech event', async (t) => {
  const restore = environment();
  const states: string[] = [];
  t.mock.method(VoiceRealtimeAudio.prototype, 'start', async () => {});
  const session = new VoiceRealtimeSession({
    ...options,
    onState: (state) => states.push(state),
  });
  try {
    const started = session.start();
    await turn();
    const socket = Socket.instances[0];
    socket.receive({ type: 'voice.context_ready' });
    await turn();
    assert.equal(socket.sent.find((event) => event['type'] === 'voice.activate')?.['greet'], true);
    socket.receive({ type: 'voice.active' });
    await started;
    assert.equal(states.at(-1), 'thinking');
    socket.receive({ type: 'input_audio_buffer.speech_started' });
    assert.equal(states.at(-1), 'listening');
  } finally {
    await session.stop();
    restore();
  }
});

it('uses only native captions, groups phrases by timing, and keeps PCM off app control', async () => {
  const restore = environment();
  const captions: Array<[string, boolean | undefined]> = [];
  const session = new VoiceRealtimeSession({
    ...options,
    onAssistantCaption: (text, fresh) => captions.push([text, fresh]),
  });
  try {
    const started = session.start();
    await turn();
    const socket = Socket.instances[0];
    await prepare(socket);
    socket.receive({ type: 'voice.active' });
    await started;
    const media = Media.instances[0];
    media.transcript('Hello', 0, 300);
    media.transcript(' there.', 450, 800);
    media.transcript('New reply.', 4_000, 4_600);
    socket.receive({ type: 'voice.transcript', speaker: 'assistant', delta: 'duplicate' });
    socket.receive({ type: 'voice.audio', sequence: 1, delta: 'invalid' });
    assert.deepEqual(captions, [
      ['Hello', true],
      [' there.', false],
      ['New reply.', true],
    ]);
    session.setMuted(true);
    assert.equal(media.muted, true);
    session.setMuted(false);
    assert.equal(media.muted, false);
    assert.deepEqual(
      socket.sent.filter((e) => e['type'] === 'voice.control').map((e) => e['action']),
      ['mute', 'unmute'],
    );
    assert.ok(
      socket.sent.every(
        (e) => e['type'] !== 'voice.audio' && !String(e['type']).startsWith('voice.playback'),
      ),
    );
  } finally {
    await session.stop();
    restore();
  }
});

for (const failure of ['network', 'renewal', 'silent-socket']) {
  it(`recovers ${failure} with the same media owner, mute, screen, memories and greeting ledger`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const restore = environment();
    let memories: MemoryEntry[] = [{ id: 'preference', summary: 'Orange', timestamp: 1 }];
    const states: string[] = [];
    const session = new VoiceRealtimeSession({
      ...options,
      getMemories: () => memories,
      onState: (state) => states.push(state),
    });
    try {
      const started = session.start();
      await turn();
      const first = Socket.instances[0];
      await prepare(first);
      first.receive({ type: 'voice.active' });
      await started;
      session.setMuted(true);
      if (failure === 'silent-socket') t.mock.timers.tick(15_000);
      else {
        if (failure === 'renewal') first.receive({ type: 'voice.closed', retryable: true });
        first.close();
      }
      assert.equal(states.at(-1), 'connecting');
      const media = Media.instances[0];
      assert.equal(media.stops, 0);
      assert.equal(media.disconnects, 1);
      session.updateScreen({ kind: 'text', text: 'New selection' });
      memories = [];
      t.mock.timers.tick(250);
      await turn();
      const second = Socket.instances[1];
      assert.ok(second);
      assert.deepEqual(
        second.sent.find((e) => e['type'] === 'voice.initialize'),
        { type: 'voice.initialize', memories: [] },
      );
      await prepare(second);
      assert.deepEqual(
        second.sent.find((e) => e['type'] === 'voice.activate'),
        { type: 'voice.activate', greet: false, screen: { kind: 'text', text: 'New selection' } },
      );
      second.receive({ type: 'voice.active' });
      assert.equal(Media.instances.length, 1);
      assert.equal(media.offers, 2);
      assert.equal(media.muted, true);
      assert.equal(states.at(-1), 'listening');
      await session.stop();
      t.mock.timers.tick(60_000);
      await turn();
      assert.equal(Socket.instances.length, 2);
    } finally {
      await session.stop();
      restore();
    }
  });
}

it('stops an inaudible paid session on autoplay refusal without reconnecting', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const restore = environment();
  const errors: string[] = [];
  const session = new VoiceRealtimeSession({
    ...options,
    onError: (message) => errors.push(message),
  });
  try {
    const started = session.start();
    await turn();
    const socket = Socket.instances[0];
    await prepare(socket);
    socket.receive({ type: 'voice.active' });
    await started;
    Media.instances[0].events.failed('Playback needs permission', false);
    await turn();
    t.mock.timers.tick(60_000);
    await turn();
    assert.deepEqual(errors, ['Playback needs permission']);
    assert.equal(Socket.instances.length, 1);
    assert.equal(Media.instances[0].stops, 1);
  } finally {
    await session.stop();
    restore();
  }
});

for (const frame of ['', Buffer.alloc(3).toString('base64'), '!invalid!']) {
  it('retained legacy player rejects malformed PCM', () =>
    assert.throws(() => base64ToFloat32(frame)));
}

it('carries website reference on activation and updates it silently without restarting voice', async () => {
  const restore = environment();
  let websiteContext = { product: 'First' };
  const session = new VoiceRealtimeSession({ ...options, getWebsiteContext: () => websiteContext });
  try {
    const started = session.start();
    const socket = Socket.instances[0];
    await prepare(socket);
    socket.receive({ type: 'voice.active' });
    await started;
    assert.deepEqual(
      socket.sent.find((event) => event.type === 'voice.webrtc.offer')?.websiteContext,
      websiteContext,
    );
    assert.deepEqual(
      socket.sent.find((event) => event.type === 'voice.activate')?.websiteContext,
      websiteContext,
    );
    websiteContext = { product: 'Second' };
    session.updateWebsiteContext(websiteContext);
    assert.deepEqual(socket.sent.at(-1), { type: 'voice.context', websiteContext });
    session.updateScreen(null);
    assert.equal(Socket.instances.length, 1);
    assert.equal(Media.instances[0].stops, 0);
    const stop = session.stop();
    assert.strictEqual(session.stop(), stop);
    await stop;
    assert.equal(Media.instances[0].stops, 1);
  } finally {
    await session.stop();
    restore();
  }
});

it('stop waits for native media cleanup and shares that completion with concurrent callers', async () => {
  const restore = environment();
  const session = new VoiceRealtimeSession(options);
  const released = Promise.withResolvers<void>();
  try {
    const started = session.start();
    const socket = Socket.instances[0];
    await prepare(socket);
    socket.receive({ type: 'voice.active' });
    await started;
    Media.instances[0].stopRelease = released.promise;
    let settled = false;
    const stopping = session.stop();
    void stopping.then(() => {
      settled = true;
    });
    assert.strictEqual(session.stop(), stopping);
    await turn();
    assert.equal(settled, false);
    released.resolve();
    await stopping;
    assert.equal(settled, true);
  } finally {
    released.resolve();
    await session.stop();
    restore();
  }
});
