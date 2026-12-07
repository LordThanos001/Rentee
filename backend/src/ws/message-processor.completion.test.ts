import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MessageProcessor } from './message-processor.ts';
import { AgentSession } from './agent-session.ts';
import { RpcPeer } from '../../vendor/agentplace-transport/RpcPeer.ts';
import {
  CancelableStream,
  StateTree,
  InMemoryStateBackend,
  type AgentContent,
  type AgentRunOutcome,
  createComponent,
} from '../bl/agent/agent-library.ts';

async function flush() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function* emptyEvents() {}

describe('MessageProcessor recording ownership', () => {
  it('rejects unavailable historical context before admitting a run', async () => {
    const session = new AgentSession({
      sessionKey: 'history',
      configId: 'config',
      userId: 'user',
      ttlMs: 60_000,
    });
    const tree = new StateTree(new InMemoryStateBackend());
    const processor = new MessageProcessor({
      container: {
        getAgentState: () => tree,
        createMessagingService: () => {
          throw new Error('Must not start a model run');
        },
      },
    });
    const peer = new RpcPeer({ isConnected: true, send() {}, on() {} });
    await assert.rejects(
      processor.handleMessageSend(peer, 'browser', session, {
        content: 'Explain this',
        presentationTarget: { surfaceId: 'surface', contentId: 'missing' },
      }),
      /selected answer is unavailable/,
    );
    assert.equal(session.status, 'idle');
  });

  it('passes the selected historical composition to the run rather than the live surface', async () => {
    const session = new AgentSession({
      sessionKey: 'history',
      configId: 'config',
      userId: 'user',
      ttlMs: 60_000,
    });
    const content = createComponent({
      messageId: 'home-output',
      componentName: 'Surface',
      props: {
        surfaceId: 'surface',
        component: 'Card',
        surfaceReplay: [
          {
            name: 'agentplace.a2ui.createSurface',
            value: { surfaceId: 'surface', catalogId: 'test' },
          },
          {
            name: 'agentplace.a2ui.updateComponents',
            value: {
              surfaceId: 'surface',
              components: [{ id: 'root', component: 'Card', title: 'Home' }],
            },
          },
        ],
      },
    });
    session.pushContent(content);
    session.recordA2uiEvent({
      type: 'CUSTOM',
      name: 'agentplace.a2ui.createSurface',
      value: { surfaceId: 'surface', catalogId: 'test' },
    });
    session.recordA2uiEvent({
      type: 'CUSTOM',
      name: 'agentplace.a2ui.updateComponents',
      value: {
        surfaceId: 'surface',
        components: [{ id: 'root', component: 'Card', title: 'Latest' }],
      },
    });
    const tree = new StateTree(new InMemoryStateBackend());
    let started = false;
    const processor = new MessageProcessor({
      container: {
        getAgentState: () => tree,
        createMessagingService: () => ({
          async sendMessage(params) {
            started = true;
            assert.equal(params.activeSurface?.contentId, 'home-output');
            assert.deepEqual(params.activeSurface?.sections, [
              { component: 'Card', props: { title: 'Home' } },
            ]);
            return {
              id: 'answer',
              stream: CancelableStream.fromArray<AgentContent>([]),
              events: emptyEvents(),
              agui: emptyEvents(),
              done: Promise.resolve<AgentRunOutcome>({ status: 'ok', history: [] }),
            };
          },
        }),
      },
    });
    const peer = new RpcPeer({ isConnected: true, send() {}, on() {} });
    await processor.handleMessageSend(peer, 'browser', session, {
      content: 'Explain this',
      presentationTarget: { surfaceId: 'surface', contentId: 'home-output' },
    });
    await flush();
    assert.equal(started, true);
    assert.deepEqual(session.activeSurfaceContext('surface')?.sections, [
      { component: 'Card', props: { title: 'Latest' } },
    ]);
  });
  it('hands the run the id of the user message it broadcast', async () => {
    const session = new AgentSession({
      sessionKey: 'ids',
      configId: 'config',
      userId: 'user',
      ttlMs: 60_000,
    });
    const broadcastIds: string[] = [];
    session.subscribeContent((content) => {
      if ('role' in content && content.role === 'user') {
        broadcastIds.push(content.messageId);
      }
    });
    const tree = new StateTree(new InMemoryStateBackend());
    const runIds: Array<string | undefined> = [];
    const processor = new MessageProcessor({
      container: {
        getAgentState: () => tree,
        createMessagingService: () => ({
          async sendMessage(params) {
            runIds.push(params.userMessageId);
            return {
              id: 'answer',
              stream: CancelableStream.fromArray<AgentContent>([]),
              events: emptyEvents(),
              agui: emptyEvents(),
              done: Promise.resolve<AgentRunOutcome>({ status: 'ok', history: [] }),
            };
          },
        }),
      },
    });
    const peer = new RpcPeer({ isConnected: true, send() {}, on() {} });
    await processor.handleMessageSend(peer, 'browser', session, { content: 'Hello' });
    await flush();

    assert.equal(broadcastIds.length, 1);
    assert.match(broadcastIds[0] ?? '', /^user-/);
    assert.deepEqual(runIds, broadcastIds);
  });

  for (const abort of [false, true]) {
    it(`keeps a follow-up queued through recording${abort ? ' after abort' : ''}`, async () => {
      const recording = Promise.withResolvers<AgentRunOutcome>();
      const secondRecording = Promise.withResolvers<AgentRunOutcome>();
      const tree = new StateTree(new InMemoryStateBackend());
      const session = new AgentSession({
        sessionKey: 'session',
        configId: 'config',
        userId: 'user',
        ttlMs: 60_000,
      });
      const peer = new RpcPeer({ isConnected: true, send() {}, on() {} });
      const started: string[] = [];
      const firstStream = CancelableStream.fromArray<AgentContent>([]);
      const processor = new MessageProcessor({
        container: {
          getAgentState: () => tree,
          createMessagingService: () => ({
            async sendMessage(params) {
              assert.ok(typeof params.message.content === 'string');
              started.push(params.message.content);
              return {
                id: String(started.length),
                stream:
                  started.length === 1 ? firstStream : CancelableStream.fromArray<AgentContent>([]),
                events: emptyEvents(),
                agui: emptyEvents(),
                done: started.length === 1 ? recording.promise : secondRecording.promise,
              };
            },
          }),
        },
      });
      const first = await processor.handleMessageSend(peer, 'browser', session, {
        content: 'First',
      });
      await flush();
      assert.equal(processor.getActiveResponseId('session'), first.responseId);
      session.setStatus('idle');
      if (abort) {
        assert.deepEqual(
          await processor.handleMessageAbort(session, { responseId: first.responseId }),
          { aborted: true },
        );
        assert.equal(processor.getActiveResponseId('session'), first.responseId);
      }
      const next = await processor.handleMessageSend(peer, 'browser', session, {
        content: 'Follow-up',
      });
      assert.equal(next.queued, true);
      await flush();
      assert.deepEqual(started, ['First']);
      recording.resolve({ status: abort ? 'aborted' : 'ok', history: [] });
      await flush();
      assert.deepEqual(started, ['First', 'Follow-up']);
      assert.equal(processor.getActiveResponseId('session'), next.responseId);
      assert.deepEqual(
        await processor.handleMessageAbort(session, { responseId: first.responseId }),
        {
          aborted: false,
          reason: 'nothing_to_abort',
        },
      );
      assert.equal(processor.getActiveResponseId('session'), next.responseId);
      secondRecording.resolve({ status: 'ok', history: [] });
      await flush();
      assert.equal(processor.getActiveResponseId('session'), undefined);
      assert.equal(session.status, 'idle');
    });
  }
});
