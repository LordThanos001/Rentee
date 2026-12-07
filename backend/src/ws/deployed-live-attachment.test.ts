import {
  LiveWebRtcSetupError,
  type LiveWebRtcSetup,
} from '../../vendor/agentplace-voice/live-webrtc-relay.ts';
import type { AgentContent } from '../bl/agent/agent-library.ts';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ScriptedRealtimePeer } from '../../vendor/agentplace-voice/test-utils/scripted-realtime-peer.ts';
import type { VoiceControlDecision } from '../bl/messaging/voice-control-decision.ts';
import type { LiveBackendRequest } from '../../vendor/agentplace-voice/live-conversation-context.ts';
import { AgentSession } from './agent-session.ts';
import { DeployedLiveAttachment } from './deployed-live-attachment.ts';
import { VoiceSessionHistoryClient } from './voice-session-history.ts';
import {
  InMemoryStateBackend,
  SessionManager,
  StateTree,
  createTextContent,
  createComponent,
  CancelableStream,
} from '../bl/agent/agent-library.ts';
import { createAttachmentVoiceScreenSource } from './voice-screen.ts';
import { DEFAULT_AGENT_RUN_PRESENTATION } from '../bl/messaging/agent-run-presentation.ts';
import type { PresentationTarget } from '../../../shared/ws-protocol.ts';
import type { DeployedVoiceTurnProcessor } from './deployed-voice-attachment.ts';
import { TURN_CHANNELS } from './resolve-turn-channel.ts';
import { SurfaceTool } from '../bl/tools/impl/render-surface.tool.ts';
import { CHART } from '../bl/builtin-catalog/chart.ts';
import { consumeContentStream } from '../util/consume-content-stream.ts';
import { A2UI_EVENT_NAMES } from '../../vendor/agentplace-a2ui/event-names.ts';

async function until(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail('Condition did not become true');
}

async function fixture(
  options: {
    decision?: VoiceControlDecision['action'];
    decideControl?: (
      request: LiveBackendRequest,
      signal: AbortSignal,
    ) => Promise<VoiceControlDecision>;
    acknowledgeStart?: boolean;
    expiresAt?: number;
    acknowledgeAppends?: boolean;
    processor?: DeployedVoiceTurnProcessor;
    activeResponseId?: string | null;
    getPresentationTarget?: () => PresentationTarget | undefined;
    withScreen?: boolean;
    webRtc?: boolean;
    setupError?: Error;
    history?: AgentContent[];
    localization?: { format(id: string): string };
  } = {},
) {
  const peer = new ScriptedRealtimePeer();
  const sent: Record<string, unknown>[] = [];
  const closes = new Set<() => void>();
  let closed = false;
  const client = {
    send: (event: Record<string, unknown>) => {
      sent.push(event);
    },
    onClose: (handler: () => void) => {
      closes.add(handler);
    },
    close: () => {
      if (closed) return;
      closed = true;
      for (const handler of closes) handler();
    },
  };
  const originalSend = peer.send.bind(peer);
  peer.send = (event) => {
    originalSend(event);
    queueMicrotask(() => {
      if (event['type'] === 'session.start' && options.acknowledgeStart !== false)
        peer.emit({
          type: 'session.started',
          session: { id: 'live-agent', expires_at: options.expiresAt },
        });
      if (
        options.acknowledgeAppends !== false &&
        typeof event['type'] === 'string' &&
        /^session\.(thinking|commentary|instructions)\.append$/.test(event['type'])
      )
        peer.emit({
          type: `${event['type']}ed`,
          client_event_id: event['event_id'],
          start_ms: 0,
          end_ms: 10,
        });
      if (event['type'] === 'session.close')
        peer.emit({ type: 'session.closed', usage: { seconds: 2 } });
    });
  };
  const state = new StateTree(new InMemoryStateBackend());
  const sessions = new SessionManager(state);
  const session = new AgentSession({
    sessionKey: 's1',
    configId: 'agent1',
    userId: 'u1',
    ttlMs: 60_000,
  });
  const requests: Parameters<DeployedVoiceTurnProcessor['handleMessageSend']>[3][] = [];
  const aborted: string[] = [];
  const screen = createAttachmentVoiceScreenSource({
    contracts: { Chart: CHART },
    resolveSurface: (id, contentId) => session.screenForVoice(id, contentId),
  });
  if (options.withScreen) session.bindStateUiState(state.sessions.get('s1').uiState);
  const setups: LiveWebRtcSetup[] = [];
  const history = new VoiceSessionHistoryClient(sessions);
  const attachment = await DeployedLiveAttachment.prepare({
    session,
    client,
    connect: async () => {
      assert.equal(options.webRtc, undefined);
      return peer;
    },
    connectWebRtc: options.webRtc
      ? async (setup) => {
          if (options.setupError) throw options.setupError;
          setups.push(setup);
          setTimeout(
            () => peer.emit({ type: 'session.started', session: { id: 'live-agent' } }),
            0,
          );
          return { socket: peer, sessionId: 'live-agent', sdp: 'answer' };
        }
      : undefined,
    agentInstructions: 'We are Cobalt Travel. Offer rail journeys and accessible seating.',
    localization: options.localization,
    sessionHistory: {
      loadContent: (id) =>
        options.history ? Promise.resolve(options.history) : history.loadContent(id),
      recordTranscript: (id, fragment) => history.recordTranscript(id, fragment),
      recordBatch: (id, batch, channel) => history.recordBatch(id, batch, channel),
    },
    messageProcessor: options.processor ?? {
      handleMessageSend: async (_peer, _id, _session, params) => {
        requests.push(params);
        return { accepted: true, responseId: `run-${requests.length}` };
      },
      handleMessageAbort: async (_session, params) => {
        assert.equal(typeof params.responseId, 'string');
        if (typeof params.responseId === 'string') aborted.push(params.responseId);
        return { aborted: true };
      },
      getActiveResponseId: () =>
        options.activeResponseId === undefined ? 'active-before-control' : options.activeResponseId,
    },
    screen: options.withScreen ? { kind: 'live', read: () => screen.read() } : { kind: 'absent' },
    capabilities: [],
    channel: 'voice',
    runPresentation: DEFAULT_AGENT_RUN_PRESENTATION,
    getPresentationTarget: options.getPresentationTarget,
    decideControl:
      options.decideControl ?? (async () => ({ action: options.decision ?? 'continue' })),
  });
  const transcript = (id: string, text: string, startMs = 0) =>
    peer.emit({
      type: 'session.input_transcript.delta',
      event_id: id,
      delta: text,
      start_ms: startMs,
      end_ms: startMs + 100,
    });
  const delegate = (id: string, offset = 100) =>
    peer.emit({
      type: 'session.delegation.created',
      offset_ms: offset,
      delegation: { id, target: 'client', type: 'delegation' },
    });
  return {
    setups,
    peer,
    state,
    screen,
    session,
    sessions,
    client,
    sent,
    attachment,
    transcript,
    delegate,
    requests,
    aborted,
  };
}

it('requests the first-open greeting once, after native activation', async () => {
  const f = await fixture({ acknowledgeStart: false });
  try {
    const starting = f.attachment.activate({ speakFirst: true });
    await f.attachment.activate({ speakFirst: true });
    assert.equal(f.peer.sentOfType('session.instructions.append').length, 0);
    f.peer.emit({ type: 'session.started', session: { id: 'live-agent' } });
    await starting;
    await until(() => f.peer.sentOfType('session.instructions.append').length === 1);
    await f.attachment.activate({ speakFirst: true });
    const greetings = f.peer.sentOfType('session.instructions.append');
    assert.equal(greetings.length, 1);
    assert.match(String(greetings[0]?.['content']), /greet/i);
    assert.equal(greetings[0]?.['delegation_id'], null);
    assert.equal(f.requests.length, 0);
  } finally {
    f.client.close();
  }
});

it('keeps a later voice activation silent when the browser declines the greeting', async () => {
  const f = await fixture();
  try {
    await f.attachment.activate({ speakFirst: false });
    assert.equal(f.peer.sentOfType('session.instructions.append').length, 0);
    assert.doesNotMatch(JSON.stringify(f.peer.sentOfType('session.start')), /Greet the user/);
  } finally {
    f.client.close();
  }
});

for (const speaker of ['input', 'output']) {
  it(`does not restart a greeting after ${speaker} speech while WebRTC activation is pending`, async () => {
    const f = await fixture({ webRtc: true, acknowledgeAppends: false });
    try {
      await f.attachment.createMedia('v=0');
      f.attachment.injectContext('The welcome screen finished loading.');
      const activating = f.attachment.activate({ speakFirst: true });
      await until(() => f.peer.sentOfType('session.thinking.append').length === 1);
      f.peer.emit({
        type: `session.${speaker}_transcript.delta`,
        event_id: 'already-speaking',
        delta: speaker === 'input' ? 'Can you help me?' : 'How can we help?',
        start_ms: 200,
        end_ms: 1000,
      });
      const update = f.peer.sentOfType('session.thinking.append')[0];
      assert.match(String(update['content']), /Update your context silently/);
      f.peer.emit({
        type: 'session.thinking.appended',
        client_event_id: update['event_id'],
        start_ms: 0,
        end_ms: 1000,
      });
      await activating;
      assert.equal(f.peer.sentOfType('session.instructions.append').length, 0);
      await f.attachment.flushed();
      assert.match(JSON.stringify(await f.sessions.loadContent('s1')), /already-speaking/);
    } finally {
      f.client.close();
    }
  });
}

for (const speakFirst of [true, false]) {
  it(`does not resend unchanged WebRTC startup context with greeting=${speakFirst}`, async () => {
    const f = await fixture({ webRtc: true });
    try {
      await f.attachment.createMedia('v=0');
      await f.attachment.activate({ speakFirst });
      await f.attachment.flushed();
      assert.equal(f.peer.sentOfType('session.thinking.append').length, 0);
      assert.equal(f.peer.sentOfType('session.instructions.append').length, Number(speakFirst));
    } finally {
      f.client.close();
    }
  });
}

it('starts native voice, streams PCM, and admits one ordinary agent turn with durable context', async () => {
  const f = await fixture();
  try {
    f.attachment.setMemories([
      { id: 'preference', summary: 'Prefers aisle seats.', timestamp: Date.now() },
    ]);
    await f.attachment.activate();
    assert.match(JSON.stringify(f.peer.sentOfType('session.start')), /Prefers aisle seats/);
    f.attachment.handleAttachmentEvent({ type: 'voice.audio', audio: 'AAAAAA==' });
    assert.equal(f.peer.sentOfType('session.input_audio.append').length, 1);
    f.peer.emit({ type: 'session.output_audio.delta', delta: 'BBBB' });
    assert.ok(f.sent.some((event) => event['type'] === 'voice.audio' && event['sequence'] === 1));
    f.transcript('u1', 'Use violet-731.');
    f.delegate('d1', 300);
    f.delegate('d1', 300);
    await until(() => f.requests.length === 1);
    assert.equal(f.requests[0]?.content, 'Use violet-731.');
    assert.match(JSON.stringify(f.requests[0]?.metadata), /voiceContext.*violet-731/);
    assert.equal(f.requests[0]?.metadata?.['channel'], 'voice');
    assert.match(JSON.stringify(f.requests[0]?.metadata), /Prefers aisle seats/);
    await f.attachment.flushed();
    assert.deepEqual(await f.sessions.loadConversation('s1'), []);
    const content = await f.sessions.loadContent('s1');
    assert.match(JSON.stringify(content), /violet-731/);
    assert.ok(content.every((item) => item.hidden));
    assert.equal(f.peer.sentOfType('response.create').length, 0);
  } finally {
    f.client.close();
  }
});

for (const queued of [false, true]) {
  it(`reports the accepted voice response before output, queued=${queued}`, async () => {
    const f = await fixture({
      processor: {
        handleMessageSend: async () => ({ accepted: !queued, queued, responseId: 'accepted-run' }),
        handleMessageAbort: async () => ({ aborted: false }),
        getActiveResponseId: () => undefined,
      },
    });
    try {
      await f.attachment.activate();
      f.transcript('u1', 'Sort the chart descending.');
      f.delegate('d1');
      await until(() => f.sent.some((event) => event['responseId'] === 'accepted-run'));
      assert.deepEqual(
        f.sent.find((event) => event['responseId'] === 'accepted-run'),
        {
          type: 'voice.run',
          busy: true,
          responseId: 'accepted-run',
        },
      );
    } finally {
      f.client.close();
    }
  });
}

it('keeps the selected historical surface current with field edits and hides sensitive values', async () => {
  const f = await fixture({ withScreen: true });
  const render = (messageId: string, title: string) => {
    const surfaceReplay = [
      {
        name: 'agentplace.a2ui.createSurface',
        value: { surfaceId: 'booking', catalogId: 'test' },
      },
      {
        name: 'agentplace.a2ui.updateComponents',
        value: {
          surfaceId: 'booking',
          components: [
            {
              id: 'root',
              component: 'Form',
              title,
              fields: [
                { id: 'name', label: 'Name', kind: 'text' },
                { id: 'card', label: 'Card', kind: 'payment' },
                { id: 'note', label: title, kind: 'text' },
              ],
            },
          ],
        },
      },
    ];
    for (const event of surfaceReplay) f.session.recordA2uiEvent({ type: 'CUSTOM', ...event });
    f.session.pushContent(
      createComponent({
        messageId,
        componentName: 'Surface',
        props: { surfaceId: 'booking', surfaceReplay },
      }),
    );
  };
  const uiState = f.state.sessions.get('s1').uiState;
  try {
    render('old-form', 'Original booking');
    render('new-form', 'Replacement booking');
    f.screen.update({ kind: 'surface', surfaceId: 'booking', contentId: 'old-form' });
    await uiState.set({ surfaces: { booking: { form: { name: 'Anna', card: 'secret-old' } } } });
    await f.attachment.activate();
    assert.match(JSON.stringify(f.peer.sentOfType('session.start')), /Name: Anna/);
    await uiState.set({ surfaces: { booking: { form: { name: 'Bea', card: 'secret-new' } } } });
    await until(() =>
      JSON.stringify(f.peer.sentOfType('session.thinking.append')).includes('Name: Bea'),
    );
    const updates = JSON.stringify(f.peer.sentOfType('session.thinking.append'));
    assert.match(updates, /Original booking/);
    assert.doesNotMatch(updates, /Replacement booking|secret-old|secret-new/);
    await f.session.importState([]);
    await until(() =>
      JSON.stringify(f.peer.sentOfType('session.thinking.append')).includes('nothing is on'),
    );
    f.screen.update({ kind: 'surface', surfaceId: 'booking' });
    f.attachment.clearScreenAction();
    await until(() =>
      JSON.stringify(f.peer.sentOfType('session.thinking.append')).includes('Replacement booking'),
    );
    const beforeDelete = f.peer.sentOfType('session.thinking.append').length;
    f.session.recordA2uiEvent({
      type: 'CUSTOM',
      name: 'agentplace.a2ui.deleteSurface',
      value: { surfaceId: 'booking' },
    });
    await until(() =>
      JSON.stringify(f.peer.sentOfType('session.thinking.append').slice(beforeDelete)).includes(
        'nothing is on',
      ),
    );
    f.client.close();
    const count = f.peer.sent.length;
    await uiState.set({ surfaces: { booking: { form: { name: 'After close' } } } });
    await delay(10);
    assert.equal(f.peer.sent.length, count);
  } finally {
    f.client.close();
    f.session.cleanup();
  }
});

it('withholds a screen that arrives before delegated run admission resolves', async () => {
  let releaseAdmission: () => void = () => {};
  const admission = new Promise<void>((resolve) => {
    releaseAdmission = resolve;
  });
  let rendered = false;
  const f = await fixture({
    withScreen: true,
    processor: {
      handleMessageSend: async (_peer, _id, session) => {
        const tool = new SurfaceTool({ contract: CHART, catalogId: 'test' });
        await tool.execute(
          {
            surfaceId: 'fast-chart',
            chartType: 'bar',
            categories: ['January', 'February'],
            series: [{ label: 'Samples', values: [12, 18] }],
          },
          {
            runner: { state: undefined },
            toolCallId: 'fast-render',
            emitCustomEvent: (name, value) => {
              session.recordA2uiEvent({ type: 'CUSTOM', name, value }, 'fast-run');
            },
          },
        );
        rendered = true;
        await admission;
        return { accepted: true, responseId: 'fast-run' };
      },
      handleMessageAbort: async () => ({ aborted: false }),
      getActiveResponseId: () => undefined,
    },
  });
  try {
    f.screen.update({ kind: 'surface', surfaceId: 'fast-chart' });
    await f.attachment.activate();
    f.transcript('request', 'Show a chart.');
    f.delegate('delegation');
    await until(() => rendered);
    assert.equal(f.peer.sentOfType('session.thinking.append').length, 0);
    releaseAdmission();
    await until(() =>
      JSON.stringify(f.peer.sentOfType('session.thinking.append')).includes('2 categories'),
    );
    assert.equal(f.peer.sentOfType('session.commentary.append').length, 0);
    f.session.broadcastContent({ type: 'finish', messageId: 'finish', responseId: 'fast-run' });
    await until(() =>
      JSON.stringify(f.peer.sentOfType('session.thinking.append')).includes('2 categories'),
    );
  } finally {
    releaseAdmission();
    f.client.close();
    f.session.cleanup();
  }
});

for (const webRtc of [undefined, true]) {
  it(`identifies a selected chart separately from its chart data at startup, WebRTC=${Boolean(webRtc)}`, async () => {
    const f = await fixture({ withScreen: true, webRtc });
    try {
      const tool = new SurfaceTool({ contract: CHART, catalogId: 'test' });
      await tool.execute(
        {
          surfaceId: 'sample-chart',
          chartType: 'bar',
          title: 'Sample monthly sales',
          categories: ['January', 'February', 'March', 'April', 'May'],
          series: [{ label: 'Units sold', values: [24, 31, 28, 42, 37] }],
        },
        {
          runner: { state: undefined },
          toolCallId: 'chart-call',
          emitCustomEvent: (name, value) => {
            f.session.recordA2uiEvent({ type: 'CUSTOM', name, value }, 'prior-run');
          },
        },
      );
      f.screen.update({ kind: 'surface', surfaceId: 'sample-chart' });
      if (webRtc) await f.attachment.createMedia('v=0');
      await f.attachment.activate();
      const startup = JSON.stringify(webRtc ? f.setups : f.peer.sentOfType('session.start'));
      assert.match(startup, /CURRENT SCREEN: Visible components: Chart \(5 categories, 1 series\)/);
      assert.match(
        startup,
        /Text alternative of those components \(data only, not additional visible UI\)/,
      );
      assert.match(startup, /January: Units sold: 24/);
      assert.match(startup, /May: Units sold: 37/);
      assert.match(startup, /Bar chart/);
      assert.doesNotMatch(startup, /\| Category/);
      assert.doesNotMatch(startup, /shown content|Visible components: Table/);
      assert.equal(f.requests.length, 0);
      assert.equal(f.peer.sentOfType('session.commentary.append').length, 0);
    } finally {
      f.client.close();
      f.session.cleanup();
    }
  });

  it(`streams committed chart data before finish while keeping previews quiet, WebRTC=${Boolean(webRtc)}`, async () => {
    const f = await fixture({ withScreen: true, webRtc });
    try {
      f.screen.update({ kind: 'surface', surfaceId: 'chart' });
      if (webRtc) {
        await f.attachment.createMedia('v=0');
      }
      await f.attachment.activate();
      f.transcript('chart-request', 'Show a demo chart with sample data.');
      f.delegate('chart-delegation');
      await until(() => f.sent.some((event) => event['responseId'] === 'run-1'));
      const tool = new SurfaceTool({
        contract: CHART,
        catalogId: 'test',
        getSurfaceSnapshot: (id) => f.session.surfaceSnapshot(id),
      });
      const emit = (name: string, value: unknown) => {
        f.session.recordA2uiEvent({ type: 'CUSTOM', name, value }, 'run-1');
      };
      const input = {
        surfaceId: 'chart',
        chartType: 'bar',
        title: 'Monthly sample values',
        categories: ['January', 'February', 'March', 'April'],
        series: [{ label: 'Sample', values: [12, 18, 15, 23] }],
      };
      tool.streamPartialInput({ surfaceId: 'chart', title: input.title }, emit, {
        toolCallId: 'chart-call',
      });
      await until(() =>
        JSON.stringify(f.peer.sentOfType('session.thinking.append')).includes(
          'still being prepared',
        ),
      );
      const previewUpdates = f.peer.sentOfType('session.thinking.append').length;
      for (const count of [2, 3, 4]) {
        tool.streamPartialInput(
          {
            ...input,
            series: [{ label: 'Sample', values: input.series[0].values.slice(0, count) }],
          },
          emit,
          { toolCallId: 'chart-call' },
        );
        await delay(10);
      }
      assert.equal(f.peer.sentOfType('session.thinking.append').length, previewUpdates);
      assert.equal(f.peer.sentOfType('session.commentary.append').length, 0);
      assert.doesNotMatch(
        JSON.stringify(f.peer.sentOfType('session.thinking.append')),
        /categories|Sample|Monthly/,
      );
      const rendered = await tool.execute(input, {
        runner: { state: undefined },
        toolCallId: 'chart-call',
        emitCustomEvent: emit,
      });
      await delay(20);
      assert.equal(f.peer.sentOfType('session.thinking.append').length, previewUpdates);
      assert.equal(f.peer.sentOfType('session.commentary.append').length, 0);
      const anchor = createComponent({
        messageId: 'accepted-chart',
        responseId: 'run-1',
        componentName: 'Surface',
        props: rendered.uiProps ?? {},
        fallbackText: rendered.fallbackMarkdown,
        streaming: {
          toolName: 'RenderChart',
          toolCallId: 'chart-call',
          state: 'output-available',
        },
      });
      f.session.broadcastContent(anchor);
      f.session.pushContent(anchor);
      f.screen.update({ kind: 'surface', surfaceId: 'chart', contentId: 'accepted-chart' });
      f.attachment.clearScreenAction();
      await until(() =>
        JSON.stringify(f.peer.sentOfType('session.commentary.append')).includes('4 categories'),
      );
      const chartUpdates = f.peer.sentOfType('session.commentary.append').length;
      assert.ok(chartUpdates > 0);
      assert.equal(f.session.screenForVoice('chart', 'accepted-chart')?.runId, 'run-1');
      f.session.broadcastContent(
        createTextContent({
          messageId: 'chart-result',
          responseId: 'run-1',
          content: 'Here is a bar chart with four months of sample values.',
        }),
      );
      f.session.broadcastContent({
        type: 'finish',
        messageId: 'finish',
        responseId: 'run-1',
      });
      await until(() => f.peer.sentOfType('session.commentary.append').length > chartUpdates);
      const result = f.peer.sentOfType('session.commentary.append').at(-1);
      assert.equal(result?.['delegation_id'], 'chart-delegation');
      assert.match(String(result?.['content']), /four months of sample values/);
      await until(() =>
        JSON.stringify(f.peer.sentOfType('session.thinking.append')).includes('4 categories'),
      );
    } finally {
      f.client.close();
      f.session.cleanup();
    }
  });
}

it('keeps web-search progress quiet and starts its count afresh for each delegated turn', async () => {
  const f = await fixture();
  try {
    await f.attachment.activate();
    for (let index = 1; index <= 2; index++) {
      f.transcript(`u${index}`, `Research option ${index}.`, (index - 1) * 200);
      f.delegate(`d${index}`, (index - 1) * 200 + 100);
      await until(() => f.requests.length === index);
      f.session.broadcastContent(
        createComponent({
          messageId: `search-${index}`,
          responseId: `run-${index}`,
          componentName: 'Search',
          props: {},
          streaming: {
            toolName: 'web_search',
            toolCallId: `search-${index}`,
            state: 'output-available',
          },
        }),
      );
      await until(() =>
        f.peer
          .sentOfType('session.thinking.append')
          .some(
            (event) =>
              event['delegation_id'] === `d${index}` &&
              JSON.stringify(event).includes('Checking the web'),
          ),
      );
      f.session.broadcastContent({
        type: 'finish',
        messageId: 'finish',
        responseId: `run-${index}`,
      });
      assert.equal(f.peer.sentOfType('session.commentary.append').length, 0);
    }
  } finally {
    f.client.close();
  }
});

it('coalesces screen changes while the provider is acknowledging the previous screen', async () => {
  const f = await fixture({ withScreen: true, acknowledgeAppends: false });
  const acknowledge = (event: Record<string, unknown> | undefined) => {
    assert.ok(event);
    f.peer.emit({
      type: 'session.thinking.appended',
      client_event_id: event['event_id'],
      start_ms: 0,
      end_ms: 10,
    });
  };
  try {
    await f.attachment.activate();
    f.screen.update({ kind: 'text', text: 'First selection' });
    f.attachment.clearScreenAction();
    await until(() => f.peer.sentOfType('session.thinking.append').length === 1);
    for (let index = 0; index < 80; index++) {
      f.screen.update({ kind: 'text', text: `Selection ${index}` });
      f.attachment.clearScreenAction();
    }
    acknowledge(f.peer.sentOfType('session.thinking.append')[0]);
    await until(() => f.peer.sentOfType('session.thinking.append').length === 2);
    const latest = f.peer.sentOfType('session.thinking.append')[1];
    assert.match(JSON.stringify(latest), /Selection 79/);
    acknowledge(latest);
    await delay(10);
    assert.equal(f.peer.sentOfType('session.thinking.append').length, 2);
    assert.ok(f.sent.every((event) => event['type'] !== 'voice.error'));
  } finally {
    f.client.close();
  }
});

it('keeps context updates arriving during activation and projects committed locale changes', async () => {
  const f = await fixture({ acknowledgeStart: false, withScreen: true });
  try {
    const starting = f.attachment.activate();
    f.attachment.injectContext('A new result arrived during setup.');
    f.screen.update({ kind: 'text', text: 'Selection changed during startup.' });
    f.attachment.clearScreenAction();
    assert.equal(f.peer.sentOfType('session.thinking.append').length, 0);
    f.peer.emit({ type: 'session.started', session: { id: 'live-agent' } });
    await starting;
    await until(() =>
      JSON.stringify(f.peer.sentOfType('session.thinking.append')).includes('new result'),
    );
    await until(() =>
      JSON.stringify(f.peer.sentOfType('session.thinking.append')).includes(
        'Selection changed during startup',
      ),
    );
    await f.session.proposeLocale('ru', 'explicit');
    await until(() =>
      JSON.stringify(f.peer.sentOfType('session.thinking.append')).includes('language is ru'),
    );
  } finally {
    f.client.close();
  }
});

it('labels only explicit typed channels as new text-chat input', async () => {
  const f = await fixture();
  try {
    await f.attachment.activate();
    for (const channel of [...TURN_CHANNELS, undefined]) {
      f.session.broadcastContent(
        createTextContent({
          messageId: `input-${channel}`,
          role: 'user',
          channel,
          content: `Request from ${channel}`,
        }),
      );
    }
    f.attachment.injectContext('All channel events observed.');
    await until(() =>
      f.peer
        .sentOfType('session.thinking.append')
        .some((event) => String(event['content']).includes('All channel events observed.')),
    );
    const chatUpdates = f.peer
      .sentOfType('session.thinking.append')
      .filter((event) => String(event['content']).includes('The user sent this in text chat'));
    assert.equal(chatUpdates.length, 2);
    assert.match(String(chatUpdates[0]['content']), /Request from omnibox/);
    assert.match(String(chatUpdates[1]['content']), /Request from chat/);
    assert.equal(f.requests.length, 0);
  } finally {
    f.client.close();
  }
});

for (const queued of [false, true]) {
  it(`does not reintroduce a delegated request as typed input, queued=${queued}`, async () => {
    const echo = createTextContent({
      messageId: 'voice-user-echo',
      responseId: 'voice-run',
      role: 'user',
      channel: 'voice',
      content: 'Randomize the chart.',
    });
    const f = await fixture({
      processor: {
        handleMessageSend: async (_peer, _id, session) => {
          if (!queued) session.broadcastContent(echo);
          return { accepted: !queued, queued, responseId: 'voice-run' };
        },
        handleMessageAbort: async () => ({ aborted: false }),
        getActiveResponseId: () => undefined,
      },
    });
    try {
      await f.attachment.activate();
      f.transcript('speech', 'Randomize the chart.');
      f.delegate('delegation');
      await until(() => f.sent.some((event) => event['responseId'] === 'voice-run'));
      if (queued) f.session.broadcastContent(echo);
      f.session.broadcastContent(
        createTextContent({
          messageId: 'voice-answer',
          responseId: 'voice-run',
          content: 'The chart order was randomized.',
        }),
      );
      f.session.broadcastContent({ type: 'finish', messageId: 'finish', responseId: 'voice-run' });
      await until(() => f.peer.sentOfType('session.commentary.append').length > 0);
      assert.doesNotMatch(
        JSON.stringify(f.peer.sentOfType('session.thinking.append')),
        /The user sent this in text chat/,
      );
      assert.ok(
        f.peer
          .sentOfType('session.commentary.append')
          .every((event) => event['delegation_id'] === 'delegation'),
      );
    } finally {
      f.client.close();
    }
  });
}

it('attributes output emitted before admission completes to its actual delegation', async () => {
  const f = await fixture({
    processor: {
      handleMessageSend: async (_peer, _id, session) => {
        session.broadcastContent(
          createTextContent({
            messageId: 'answer',
            responseId: 'fast-run',
            content: 'There are six seats.',
          }),
        );
        session.broadcastContent({ type: 'finish', messageId: 'finish', responseId: 'fast-run' });
        return { accepted: true, responseId: 'fast-run' };
      },
      handleMessageAbort: async () => ({ aborted: false }),
      getActiveResponseId: () => undefined,
    },
  });
  try {
    await f.attachment.activate();
    f.transcript('u1', 'How many seats?');
    f.delegate('d1');
    await until(() => f.peer.sentOfType('session.commentary.append').length > 0);
    assert.ok(
      f.peer
        .sentOfType('session.commentary.append')
        .every((event) => event['delegation_id'] === 'd1'),
    );
    assert.ok(f.sent.some((event) => event['type'] === 'voice.run' && event['busy'] === false));
  } finally {
    f.client.close();
  }
});

for (const activeResponseId of [null, 'active-before-control']) {
  it(`yields speech with ${activeResponseId ? 'active' : 'idle'} work while voice stays usable`, async () => {
    let decisions = 0;
    const f = await fixture({
      activeResponseId,
      decideControl: async () => ({ action: ++decisions === 1 ? 'yield' : 'continue' }),
    });
    try {
      await f.attachment.activate();
      f.transcript('pause', 'Stop talking, let me finish.');
      f.delegate('pause');
      await until(() => f.peer.sentOfType('session.instructions.append').length > 0);
      const instruction = f.peer.sentOfType('session.instructions.append').at(-1);
      assert.equal(instruction?.['delegation_id'], 'pause');
      assert.match(String(instruction?.['content']), /listen/);
      assert.deepEqual(f.requests, []);
      assert.deepEqual(f.aborted, []);
      assert.equal(f.peer.sentOfType('session.close').length, 0);
      f.attachment.handleAttachmentEvent({ type: 'voice.audio', audio: 'AAAAAA==' });
      assert.equal(f.peer.sentOfType('session.input_audio.append').length, 1);
      f.transcript('next', 'Change the chart to blue.', 200);
      f.delegate('next', 300);
      await until(() => f.requests.length === 1);
      assert.equal(f.requests[0]?.content, 'Change the chart to blue.');
      assert.deepEqual(f.aborted, []);
    } finally {
      f.client.close();
    }
  });
}

for (const decision of ['cancel', 'end'] as const) {
  it(`routes spoken ${decision} without queuing another agent task`, async () => {
    const f = await fixture({ decision });
    try {
      await f.attachment.activate();
      f.transcript('control', decision === 'cancel' ? 'Stop the task.' : 'End voice.');
      f.delegate('control');
      await until(() =>
        decision === 'end' ? f.peer.sentOfType('session.close').length > 0 : f.aborted.length > 0,
      );
      assert.equal(f.requests.length, 0);
      assert.deepEqual(f.aborted, decision === 'cancel' ? ['active-before-control'] : []);
    } finally {
      f.client.close();
    }
  });
}

it('closes a dialed socket when the browser leaves during an unfinished history read', async () => {
  const peer = new ScriptedRealtimePeer();
  const handlers = new Set<() => void>();
  let release = () => {};
  const history = new Promise<void>((resolve) => {
    release = resolve;
  });
  const session = new AgentSession({
    sessionKey: 'preparing',
    configId: 'agent',
    userId: 'user',
    ttlMs: 60_000,
  });
  const preparing = DeployedLiveAttachment.prepare({
    session,
    client: {
      send() {},
      onClose: (handler) => {
        handlers.add(handler);
      },
      close: () => {
        for (const handler of handlers) handler();
      },
    },
    connect: async () => peer,
    sessionHistory: {
      loadContent: async () => {
        await history;
        return [];
      },
      recordBatch: async () => [],
      recordTranscript: async () => {
        throw new Error('No transcript expected');
      },
    },
    messageProcessor: {
      handleMessageSend: async () => {
        throw new Error('No work expected');
      },
      handleMessageAbort: async () => ({ aborted: false }),
      getActiveResponseId: () => undefined,
    },
    screen: { kind: 'absent' },
    capabilities: [],
    channel: 'voice',
    runPresentation: DEFAULT_AGENT_RUN_PRESENTATION,
    decideControl: async () => ({ action: 'continue' }),
  });
  await Promise.resolve();
  for (const handler of handlers) handler();
  assert.equal(peer.closed, true);
  release();
  await assert.rejects(preparing, /context could not be prepared/);
});

for (const failure of ['timeout', 'disconnect', 'invalid'] as const) {
  it(`does not act on a ${failure} control decision or its late result`, async (t) => {
    const deadline = new AbortController();
    let finish = (_value: VoiceControlDecision) => {};
    let controls = 0;
    const f = await fixture({
      decideControl: async () => {
        if (++controls > 1) return { action: 'continue' };
        if (failure === 'invalid') throw new Error('Invalid structured output');
        return new Promise<VoiceControlDecision>((resolve) => {
          finish = resolve;
        });
      },
    });
    try {
      await f.attachment.activate();
      t.mock.method(AbortSignal, 'timeout', (ms: number) => {
        assert.equal(ms, 8000);
        return deadline.signal;
      });
      f.transcript('u1', 'Stop the task.');
      f.delegate('d1');
      await until(() => controls === 1);
      if (failure === 'disconnect') f.client.close();
      else {
        if (failure === 'timeout') deadline.abort(new Error('deadline'));
        await until(() =>
          f.peer
            .sentOfType('session.commentary.append')
            .some(
              (event) =>
                event['delegation_id'] === 'd1' &&
                JSON.stringify(event).includes('could not be confirmed'),
            ),
        );
      }
      finish({ action: 'cancel' });
      await delay(10);
      assert.deepEqual(f.aborted, []);
      assert.deepEqual(f.requests, []);
      if (failure !== 'disconnect') {
        t.mock.restoreAll();
        f.transcript('u2', 'Use blue instead.', 200);
        f.delegate('d2', 300);
        await until(() => f.requests.length === 1);
        assert.deepEqual(f.aborted, []);
      }
    } finally {
      t.mock.restoreAll();
      f.client.close();
    }
  });
}

it('binds late cancellation to the originally observed task', async () => {
  let activeId = 'original';
  let finish = (_value: VoiceControlDecision) => {};
  let deciding = false;
  const aborted: string[] = [];
  const f = await fixture({
    decideControl: async () => {
      deciding = true;
      return new Promise<VoiceControlDecision>((resolve) => {
        finish = resolve;
      });
    },
    processor: {
      getActiveResponseId: () => activeId,
      handleMessageSend: async () => assert.fail('Cancellation must not enqueue work'),
      handleMessageAbort: async (_session, params) => {
        assert.ok(typeof params.responseId === 'string');
        aborted.push(params.responseId);
        return { aborted: false };
      },
    },
  });
  try {
    await f.attachment.activate();
    f.transcript('u1', 'Cancel the task.');
    f.delegate('d1');
    await until(() => deciding);
    activeId = 'replacement';
    finish({ action: 'cancel' });
    await until(() => aborted.length === 1);
    assert.deepEqual(aborted, ['original']);
    await until(() =>
      JSON.stringify(f.peer.sentOfType('session.commentary.append')).includes(
        'No active task was stopped',
      ),
    );
  } finally {
    f.client.close();
  }
});

it('delegates with the current browser presentation target and preserves voice metadata', async () => {
  let selected: PresentationTarget | undefined = { surfaceId: 'first', contentId: 'render-1' };
  const f = await fixture({ getPresentationTarget: () => selected });
  try {
    await f.attachment.activate();
    selected = { surfaceId: 'second', contentId: 'render-2' };
    f.transcript('u1', 'Add another option here.');
    f.delegate('d1');
    await until(() => f.requests.length === 1);
    assert.deepEqual(f.requests[0]?.presentationTarget, selected);
    assert.equal(f.requests[0]?.metadata?.['channel'], 'voice');
    assert.ok(f.requests[0]?.metadata?.['voiceContext']);
    selected = undefined;
    f.transcript('u2', 'Now do a new task.', 200);
    f.delegate('d2', 300);
    await until(() => f.requests.length === 2);
    assert.equal(f.requests[1]?.presentationTarget, undefined);
  } finally {
    f.client.close();
  }
});

it('keeps the original presentation target when selection changes during control classification', async () => {
  for (const initial of [undefined, { surfaceId: 'booking', contentId: 'old-render' }]) {
    let selected: PresentationTarget | undefined = initial;
    let finish = (_decision: VoiceControlDecision) => {};
    let deciding = false;
    const f = await fixture({
      getPresentationTarget: () => selected,
      decideControl: () => {
        deciding = true;
        return new Promise<VoiceControlDecision>((resolve) => {
          finish = resolve;
        });
      },
    });
    try {
      await f.attachment.activate();
      f.transcript('u1', 'Add another option here.');
      f.delegate('d1');
      await until(() => deciding);
      selected = { surfaceId: 'booking', contentId: 'new-render' };
      finish({ action: 'continue' });
      await until(() => f.requests.length === 1);
      assert.deepEqual(f.requests[0].presentationTarget, initial);
    } finally {
      f.client.close();
    }
  }
});

it('clears saved visitor notes in Live and in subsequent delegation context', async () => {
  const f = await fixture();
  try {
    f.attachment.setMemories([
      { id: 'old', summary: 'Prefers aisle seats.', timestamp: Date.now() },
    ]);
    await f.attachment.activate();
    f.attachment.setMemories([]);
    await until(() =>
      JSON.stringify(f.peer.sentOfType('session.thinking.append')).includes('visitor notes: none'),
    );
    f.transcript('u1', 'Find available flights.');
    f.delegate('d1');
    await until(() => f.requests.length === 1);
    assert.match(JSON.stringify(f.requests[0]?.metadata), /visitor notes: none/);
    assert.doesNotMatch(JSON.stringify(f.requests[0]?.metadata), /aisle seats/);
  } finally {
    f.client.close();
  }
});

for (const reason of ['expired', 'connection_lost', 'content']) {
  it(`reports ${reason} recovery without canceling or restarting backend work`, async () => {
    const f = await fixture();
    try {
      await f.attachment.activate();
      assert.ok(f.sent.some((event) => event['type'] === 'voice.run' && event['busy'] === true));
      f.transcript('saved-before-loss', 'Remember the current screen.');
      f.peer.emit({ type: 'session.closed', reason, usage: { seconds: 2 } });
      await f.attachment.flushed();
      assert.deepEqual(
        f.sent.find((event) => event['type'] === 'voice.closed'),
        {
          type: 'voice.closed',
          retryable: reason !== 'content',
        },
      );
      assert.equal(f.aborted.length, 0);
      assert.equal(f.requests.length, 0);
      const history = await new VoiceSessionHistoryClient(f.sessions).loadContent(
        f.session.sessionKey,
      );
      assert.ok(
        history.some(
          (item) => item.type === 'TXT' && item.content === 'Remember the current screen.',
        ),
      );
    } finally {
      f.client.close();
    }
  });
}

it('renews with an unacknowledged context update without turning renewal into a fatal error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const f = await fixture({ acknowledgeAppends: false, expiresAt: 1020 });
  try {
    await f.attachment.activate();
    f.attachment.injectContext('Backend work is still running.');
    t.mock.timers.tick(200);
    await Promise.resolve();
    assert.ok(f.peer.sentOfType('session.thinking.append').length > 0);
    t.mock.timers.tick(5_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(
      f.sent.filter((event) => event['type'] === 'voice.error'),
      [],
    );
    assert.deepEqual(
      f.sent.find((event) => event['type'] === 'voice.closed'),
      { type: 'voice.closed', retryable: true },
    );
    assert.equal(f.aborted.length, 0);
  } finally {
    f.client.close();
  }
});

for (const retryable of [true, false]) {
  it(`WebRTC setup propagates retryable=${retryable} without a terminal warning during cleanup`, async () => {
    const f = await fixture({
      webRtc: true,
      setupError: new LiveWebRtcSetupError('Setup refused', retryable),
    });
    try {
      await f.attachment.createMedia('v=0');
      assert.deepEqual(
        f.sent.filter((event) => event['type'] === 'voice.closed'),
        [{ type: 'voice.closed', retryable }],
      );
      assert.equal(
        f.sent.some((event) => event['type'] === 'voice.error'),
        !retryable,
      );
    } finally {
      f.client.close();
    }
  });
}

it('WebRTC setup refused for credits tells the visitor in their language', async () => {
  for (const [localization, message] of [
    [{ format: (id: string) => `fr:${id}` }, 'fr:error.creditsExhausted'],
    [
      undefined,
      'This agent has run out of credits. Please contact the agent owner to restore service.',
    ],
  ] as const) {
    const f = await fixture({
      webRtc: true,
      localization,
      setupError: new LiveWebRtcSetupError('Voice media setup failed', false, 4005),
    });
    try {
      await f.attachment.createMedia('v=0');
      assert.deepEqual(
        f.sent.filter(
          (event) => event['type'] === 'voice.error' || event['type'] === 'voice.closed',
        ),
        [
          { type: 'voice.error', message },
          { type: 'voice.closed', retryable: false },
        ],
      );
    } finally {
      f.client.close();
    }
  }
});

it('WebRTC closed mid-session for credits tells the visitor in their language', async () => {
  const f = await fixture({ webRtc: true, localization: { format: (id) => `fr:${id}` } });
  try {
    await f.attachment.createMedia('v=0');
    f.peer.close(4005, 'Voice is unavailable at your current credit balance.');
    assert.deepEqual(
      f.sent.filter((event) => event['type'] === 'voice.error'),
      [{ type: 'voice.error', message: 'fr:error.creditsExhausted' }],
    );
  } finally {
    f.client.close();
  }
});

it('WebRTC seeds profile, typed conversation, visitor facts and selected screen before media, then refreshes setup races', async () => {
  const f = await fixture({
    webRtc: true,
    withScreen: true,
    activeResponseId: 'existing-work',
    history: [
      createTextContent({ messageId: 'old', content: 'Earlier long answer '.repeat(1000) }),
      createTextContent({
        messageId: 'question',
        role: 'user',
        content: 'I want a train to Paris.',
      }),
      createTextContent({ messageId: 'answer', content: 'We found the morning train.' }),
    ],
  });
  try {
    f.screen.update({ kind: 'text', text: 'Paris booking form, date field is empty.' });
    f.attachment.setMemories([
      { id: 'seat', summary: 'Prefers aisle seats only on long trips.', timestamp: Date.now() },
    ]);
    await f.attachment.createMedia('v=0');
    assert.equal(f.setups.length, 1);
    assert.equal(f.peer.sentOfType('session.start').length, 0);
    assert.match(f.setups[0].instructions, /Cobalt Travel/);
    const context = JSON.stringify(f.setups[0].input);
    for (const text of [
      'train to Paris',
      'morning train',
      'aisle seats only on long trips',
      'Paris booking form',
      'in progress',
    ])
      assert.ok(context.includes(text), text);
    assert.ok(f.sent.some((event) => event['type'] === 'voice.webrtc.answer'));
    f.attachment.setMemories([
      { id: 'seat', summary: 'Now prefers a window seat.', timestamp: Date.now() },
    ]);
    f.session.broadcastContent(
      createTextContent({
        messageId: 'during-setup',
        role: 'user',
        channel: 'omnibox',
        content: 'I changed the date in chat.',
      }),
    );
    const send = f.peer.send.bind(f.peer);
    let changedDuringAcknowledgement = false;
    f.peer.send = (event) => {
      send(event);
      if (
        !changedDuringAcknowledgement &&
        event['type'] === 'session.thinking.append' &&
        String(event['content']).includes('Now prefers')
      ) {
        changedDuringAcknowledgement = true;
        queueMicrotask(() => {
          f.attachment.setMemories([
            { id: 'seat', summary: 'Window only on overnight trains.', timestamp: Date.now() },
          ]);
          f.screen.update({ kind: 'text', text: 'Paris booking form, date field is now filled.' });
        });
      }
    };
    await f.attachment.activate({ speakFirst: false });
    const updates = f.peer
      .sentOfType('session.thinking.append')
      .map((event) => event['content'])
      .join('');
    assert.match(updates, /Now prefers a window seat/);
    assert.match(updates, /Window only on overnight trains/);
    assert.match(updates, /changed the date in chat/);
    assert.match(updates, /Update your context silently/);
    assert.match(updates, /date field is now filled/);
    assert.ok(
      f.peer
        .sentOfType('session.thinking.append')
        .every((event) => !String(event['content']).startsWith('CURRENT SCREEN:')),
      'The synchronized screen must not be sent again as a fresh update after activation',
    );
    assert.deepEqual(f.requests, []);
    f.attachment.handleAttachmentEvent({ type: 'voice.audio', audio: 'AAAA' });
    assert.equal(f.peer.sentOfType('session.input_audio.append').length, 0);
    f.transcript('native-user', 'Switch to tomorrow.');
    f.delegate('native-delegation');
    await until(() => f.requests.length === 1);
    await f.attachment.flushed();
    assert.equal(f.sent.filter((event) => event['type'] === 'voice.transcript').length, 0);
    assert.match(JSON.stringify(await f.sessions.loadContent('s1')), /Switch to tomorrow/);
  } finally {
    f.client.close();
  }
});

for (const webRtc of [undefined, true]) {
  it(`replaces queued progress with one result without a second ledger copy, WebRTC=${Boolean(webRtc)}`, async () => {
    const options = { webRtc, acknowledgeAppends: true };
    const f = await fixture(options);
    try {
      if (webRtc) await f.attachment.createMedia('v=0');
      await f.attachment.activate();
      f.transcript('u', 'Sort the chart.');
      f.delegate('sort');
      await until(() => f.requests.length === 1);
      await delay(10);
      options.acknowledgeAppends = false;
      f.attachment.injectContext('Hold context ingestion.');
      await until(() =>
        f.peer
          .sentOfType('session.thinking.append')
          .some((e) => e['content'] === 'Hold context ingestion.'),
      );
      const held = f.peer.sentOfType('session.thinking.append').at(-1);
      assert.ok(held);
      for (let i = 0; i < 80; i++) {
        f.session.broadcastContent({
          ...createComponent({
            messageId: `p${i}`,
            responseId: 'run-1',
            componentName: 'Progress',
            props: {},
          }),
          progress: { text: `Checked ${i} values.` },
        });
      }
      f.session.broadcastContent(
        createTextContent({
          messageId: 'result',
          responseId: 'run-1',
          content: 'The values are sorted descending.',
        }),
      );
      f.session.broadcastContent({ type: 'finish', messageId: 'finish', responseId: 'run-1' });
      f.session.broadcastContent({ type: 'finish', messageId: 'finish', responseId: 'run-1' });
      options.acknowledgeAppends = true;
      f.peer.emit({
        type: 'session.thinking.appended',
        client_event_id: held['event_id'],
        start_ms: 0,
        end_ms: 1,
      });
      await until(() => f.peer.sentOfType('session.commentary.append').length === 1);
      const result = f.peer.sentOfType('session.commentary.append')[0];
      assert.equal(result['content'], 'The values are sorted descending.');
      assert.equal(result['delegation_id'], 'sort');
      assert.doesNotMatch(
        JSON.stringify(f.peer.sentOfType('session.thinking.append')),
        /Checked \d|values are sorted|Backend result available/,
      );
      assert.ok(f.sent.every((event) => event['type'] !== 'voice.error'));
    } finally {
      f.client.close();
      f.session.cleanup();
    }
  });
}

it('discards unsent progress and late results after confirmed cancellation', async () => {
  const options = {
    acknowledgeAppends: true,
    activeResponseId: 'run-1',
    decideControl: async (request: LiveBackendRequest): Promise<VoiceControlDecision> => ({
      action: request.delegationId === 'cancel' ? 'cancel' : 'continue',
    }),
  };
  const f = await fixture(options);
  try {
    await f.attachment.activate();
    f.transcript('u1', 'Research the chart.');
    f.delegate('research');
    await until(() => f.requests.length === 1);
    await delay(10);
    options.acknowledgeAppends = false;
    f.attachment.injectContext('Hold context ingestion.');
    await until(() =>
      f.peer
        .sentOfType('session.thinking.append')
        .some((e) => e['content'] === 'Hold context ingestion.'),
    );
    const held = f.peer.sentOfType('session.thinking.append').at(-1);
    assert.ok(held);
    f.session.broadcastContent({
      ...createComponent({
        messageId: 'progress',
        responseId: 'run-1',
        componentName: 'Progress',
        props: {},
      }),
      progress: { text: 'Prepared the chart data.' },
    });
    f.transcript('u2', 'Cancel that task.', 300);
    f.delegate('cancel', 400);
    await until(() => f.aborted.length === 1);
    await delay(10);
    f.session.broadcastContent(
      createTextContent({ messageId: 'late', responseId: 'run-1', content: 'Obsolete result.' }),
    );
    f.session.broadcastContent({ type: 'finish', messageId: 'finish', responseId: 'run-1' });
    options.acknowledgeAppends = true;
    f.peer.emit({
      type: 'session.thinking.appended',
      client_event_id: held['event_id'],
      start_ms: 0,
      end_ms: 1,
    });
    await until(() => f.peer.sentOfType('session.commentary.append').length > 0);
    assert.match(
      JSON.stringify(f.peer.sentOfType('session.commentary.append')),
      /active task was stopped/,
    );
    assert.doesNotMatch(JSON.stringify(f.peer.sent), /Prepared the chart data|Obsolete result/);
  } finally {
    f.client.close();
    f.session.cleanup();
  }
});

for (const webRtc of [undefined, true]) {
  it(`streams public deltas before finish while ingestion acknowledgments are held, WebRTC=${Boolean(webRtc)}`, async () => {
    const options = { webRtc, acknowledgeAppends: true };
    const f = await fixture(options);
    try {
      if (webRtc) await f.attachment.createMedia('v=0');
      await f.attachment.activate();
      f.transcript('stream-request', 'Explain the result.');
      f.delegate('stream-delegation');
      await until(() => f.sent.some((event) => event['responseId'] === 'run-1'));
      options.acknowledgeAppends = false;
      const emit = (content: string, extra = {}) =>
        f.session.broadcastContent({
          ...createTextContent({ messageId: 'answer', responseId: 'run-1', content }),
          ...extra,
        });
      emit('private thought', { isReasoning: true });
      emit('hidden answer', { hidden: true });
      emit('echo', { voiceDelivery: { status: 'full', runId: 'run-1' } });
      emit('Go');
      emit(' ');
      emit('go');
      await until(() => f.peer.sentOfType('session.commentary.append').length > 0);
      emit(' again.');
      await until(() => f.peer.sentOfType('session.commentary.append').length === 2);
      assert.equal(
        f.peer
          .sentOfType('session.commentary.append')
          .map((e) => e['content'])
          .join(''),
        'Go go again.',
      );
      f.session.broadcastContent({ type: 'finish', messageId: 'finish', responseId: 'run-1' });
      await delay(250);
      assert.equal(f.peer.sentOfType('session.commentary.append').length, 2);
      assert.doesNotMatch(JSON.stringify(f.peer.sent), /private thought|hidden answer|echo/);
      assert.ok(f.sent.every((event) => event['type'] !== 'voice.error'));
    } finally {
      f.client.close();
      f.session.cleanup();
    }
  });
}

it('projects committed Surface data without sensitive values, raw props or repeated results', async () => {
  const f = await fixture();
  try {
    await f.attachment.activate();
    f.transcript('form-request', 'Show the form.');
    f.delegate('form');
    await until(() => f.sent.some((event) => event['responseId'] === 'run-1'));
    const surfaceId = 'credentials';
    const content = createComponent({
      messageId: 'form-output',
      responseId: 'run-1',
      componentName: 'Surface',
      props: {
        surfaceId,
        privateMetadata: 'raw-private-value',
        surfaceReplay: [
          {
            type: 'CUSTOM',
            name: A2UI_EVENT_NAMES.createSurface,
            value: {
              surfaceId,
              catalogId: 'test',
              fallbackMarkdown: 'Password secret-fallback-value',
            },
          },
          {
            type: 'CUSTOM',
            name: A2UI_EVENT_NAMES.updateComponents,
            value: {
              surfaceId,
              components: [
                { id: 'root', component: 'Column', children: ['form'] },
                {
                  id: 'form',
                  component: 'Form',
                  title: 'Account',
                  fields: [
                    {
                      id: 'password',
                      label: 'Password',
                      kind: 'password',
                      value: 'secret-prefill',
                      options: ['secret-option'],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
      fallbackMarkdown: 'secret-unchecked-fallback',
      streaming: { toolName: 'RenderForm', toolCallId: 'form-call', state: 'output-available' },
    });
    f.session.broadcastContent(content);
    await until(() => f.peer.sentOfType('session.commentary.append').length > 0);
    f.session.broadcastContent(content);
    f.session.broadcastContent({ type: 'finish', messageId: 'finish', responseId: 'run-1' });
    await delay(250);
    assert.equal(f.peer.sentOfType('session.commentary.append').length, 1);
    const sent = JSON.stringify(f.peer.sentOfType('session.commentary.append'));
    assert.match(sent, /Form.*Password: \(hidden\)/);
    assert.doesNotMatch(sent, /secret-|raw-private/);
  } finally {
    f.client.close();
    f.session.cleanup();
  }
});

it('publishes pending questions immediately and clears a failed run before the next delegation', async () => {
  const contexts: string[] = [];
  const f = await fixture({
    decideControl: async (request) => {
      contexts.push(request.context);
      return { action: 'continue' };
    },
  });
  try {
    await f.attachment.activate();
    f.transcript('question-request', 'Show a decision.');
    f.delegate('decision');
    await until(() => f.sent.some((event) => event['responseId'] === 'run-1'));
    f.session.broadcastContent(
      createComponent({
        messageId: 'question',
        responseId: 'run-1',
        componentName: 'Surface',
        props: { pendingAction: { component: 'Form', label: 'Choose the invoice destination' } },
        streaming: {
          toolName: 'RenderForm',
          toolCallId: 'question-call',
          state: 'output-available',
        },
      }),
    );
    await until(() =>
      JSON.stringify(f.peer.sentOfType('session.thinking.append')).includes(
        'Choose the invoice destination',
      ),
    );
    f.session.broadcastContent({
      type: 'error',
      messageId: 'error',
      responseId: 'run-1',
      error: 'failed',
    });
    f.transcript('next-request', 'What is next?', 300);
    f.delegate('next', 400);
    await until(() => contexts.length === 2);
    assert.doesNotMatch(contexts[1], /Choose the invoice destination/);
  } finally {
    f.client.close();
    f.session.cleanup();
  }
});

for (const webRtc of [undefined, true]) {
  it(`discards unsent output when the actual content stream is externally aborted, WebRTC=${Boolean(webRtc)}`, async () => {
    const f = await fixture({ webRtc });
    try {
      if (webRtc) await f.attachment.createMedia('v=0');
      await f.attachment.activate();
      f.transcript('work-request', 'Do the work.');
      f.delegate('work');
      await until(() => f.sent.some((event) => event['responseId'] === 'run-1'));
      const stream = CancelableStream.fromArray([
        createTextContent({ messageId: 'answer', content: 'Obsolete cancelled output' }),
      ]);
      const unsubscribe = f.session.subscribeContent((event) => {
        if (event.type === 'TXT' && event.content === 'Obsolete cancelled output') stream.abort();
      });
      try {
        await consumeContentStream(f.session, stream, 'run-1');
      } finally {
        unsubscribe();
      }
      await delay(250);
      assert.equal(stream.isAborted(), true);
      assert.equal(f.peer.sentOfType('session.commentary.append').length, 0);
      assert.doesNotMatch(
        JSON.stringify(f.peer.sent),
        /Obsolete cancelled output|Backend run finished/,
      );
      assert.match(
        JSON.stringify(f.peer.sentOfType('session.thinking.append')),
        /Backend run stopped/,
      );
    } finally {
      f.client.close();
      f.session.cleanup();
    }
  });
}

it('treats an abort during a pending iterator read as cancellation, not a backend failure', async () => {
  const f = await fixture();
  const pending = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  try {
    await f.attachment.activate();
    f.transcript('cancel-request', 'Do the work.');
    f.delegate('work');
    await until(() => f.sent.some((event) => event['responseId'] === 'run-1'));
    const stream = new CancelableStream<AgentContent>(async () =>
      (async function* () {
        yield createTextContent({ messageId: 'answer', content: 'Unsent before abort' });
        reading.resolve();
        await pending.promise;
      })(),
    );
    const consuming = consumeContentStream(f.session, stream, 'run-1');
    await reading.promise;
    stream.abort();
    pending.reject(new Error('Aborted provider read'));
    await consuming;
    await delay(250);
    assert.equal(f.peer.sentOfType('session.commentary.append').length, 0);
    assert.match(
      JSON.stringify(f.peer.sentOfType('session.thinking.append')),
      /Backend run stopped/,
    );
    assert.equal(f.session.lastTurnError, null);
  } finally {
    f.client.close();
    f.session.cleanup();
  }
});

it('delegation uses the latest website reference separately from voice context', async () => {
  const f = await fixture();
  try {
    await f.attachment.activate();
    f.attachment.setWebsiteContext({ product: 'First' });
    f.attachment.setWebsiteContext({ product: 'Second' });
    f.transcript('website-reference', 'Show this product.');
    f.delegate('website-turn', 300);
    await until(() => f.requests.length === 1);
    const metadata = f.requests[0]?.metadata;
    assert.ok(metadata && typeof metadata === 'object' && 'websiteContext' in metadata);
    assert.deepEqual(metadata.websiteContext, { product: 'Second' });
    assert.ok('voiceContext' in metadata && metadata.voiceContext);
  } finally {
    f.client.close();
    f.session.cleanup();
  }
});
