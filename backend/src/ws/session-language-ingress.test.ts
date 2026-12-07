import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, it } from 'node:test';
import { WebSocket } from 'ws';
import {
  CancelableStream,
  InMemoryStateBackend,
  StateTree,
  type AgentContent,
} from '../bl/agent/agent-library.ts';
import { isRecord } from '../util/type-guards.ts';
import { WebSocketServerAdapter } from '../../vendor/agentplace-transport/adapters/WebSocketServerAdapter.ts';
import { RpcPeer } from '../../vendor/agentplace-transport/RpcPeer.ts';
import { createWebSocketHandler, type WebSocketHandlerOptions } from './websocket-handler.ts';
import { WsSessionManager } from './session-manager.ts';
import { MessageProcessor } from './message-processor.ts';
import { SessionLocalizationService } from './session-localization.service.ts';
import { VoiceGateway } from './voice-gateway.ts';
import { VoiceUsageMeter } from './voice-usage.ts';
import { DeployedLiveAttachment } from './deployed-live-attachment.ts';

class DelayedLocaleBackend extends InMemoryStateBackend {
  readonly started = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();

  override async set<T>(path: string, value: T): Promise<void> {
    if (path.endsWith('/presentationLocale') && isRecord(value) && value['source'] === 'explicit') {
      this.started.resolve();
      await this.release.promise;
    }
    await super.set(path, value);
  }
}

async function* emptyEvents() {}

describe('browser language ingress', () => {
  for (const order of ['ws-first', 'voice-first', 'parallel'] as const) {
    it(`commits before buffered messages and voice preparation: ${order}`, {
      timeout: 5_000,
    }, async (t) => {
      const backend = new DelayedLocaleBackend();
      const state = new StateTree(backend);
      const sessions = new WsSessionManager({ stateTree: state });
      const key = 'language-ingress';
      const observed: string[] = [];
      const textStarted = Promise.withResolvers<void>();
      const voicePrepared = Promise.withResolvers<void>();
      const container: WebSocketHandlerOptions['container'] = {
        getStateConnection: () => null,
        getAgentState: () => state,
        createMessagingService: () => ({
          async sendMessage() {
            const session = sessions.get(key);
            assert.ok(session);
            observed.push(`text:${session.presentationLocale.formatLocale}`);
            textStarted.resolve();
            return {
              id: 'response',
              stream: CancelableStream.fromArray<AgentContent>([]),
              events: emptyEvents(),
              agui: emptyEvents(),
              done: Promise.resolve({ status: 'ok', history: [] }),
            };
          },
        }),
      };
      const processor = new MessageProcessor({ container });
      const localization = new SessionLocalizationService({
        build: {
          catalogRevision: 'a'.repeat(64),
          sourceLocale: 'en',
          policyVersion: 'localization-v4',
          catalogJson: '{}',
          bundles: [{ locale: 'en', messages: {} }],
          ownerOverlays: [],
        },
        resolver: { resolve: () => new Promise(() => {}) },
      });
      t.mock.method(DeployedLiveAttachment, 'prepare', async (params) => {
        observed.push(`voice:${params.session.presentationLocale.formatLocale}`);
        voicePrepared.resolve();
        throw new Error('Test boundary: no external voice provider is dialled.');
      });
      const voice = new VoiceGateway({
        decideVoiceControl: async () => ({ action: 'continue' }),
        sessionManager: sessions,
        messageProcessor: processor,
        localizationService: localization,
        relay: { baseUrl: 'ws://127.0.0.1:1', accessKey: 'unused-test-key' },
        usageMeter: new VoiceUsageMeter(null),
        capabilities: [],
        surfaceContracts: {},
        sessionHistory: {
          loadContent: async () => [],
          recordBatch: async () => [],
          recordTranscript: async () => {
            throw new Error('No transcript expected before preparation');
          },
        },
      });
      const httpServer = createServer();
      const handler = createWebSocketHandler({
        httpServer,
        container,
        sessionManager: sessions,
        messageProcessor: processor,
        localizationService: localization,
        upgradeHandlers: [voice],
      });
      const sockets: WebSocket[] = [];
      t.after(async () => {
        backend.release.resolve();
        const closed = sockets
          .filter((socket) => socket.readyState !== WebSocket.CLOSED)
          .map((socket) => {
            const ended = once(socket, 'close');
            socket.terminate();
            return ended;
          });
        await Promise.all(closed);
        handler.shutdown();
        voice.shutdown();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      });
      httpServer.listen(0, '127.0.0.1');
      await once(httpServer, 'listening');
      const address = httpServer.address();
      assert.ok(address && typeof address !== 'string');
      const connect = async (path: 'ws' | 'voice') => {
        const socket = new WebSocket(
          `ws://127.0.0.1:${address.port}/${path}?agent_session_id=${key}&locale=fr-CA&localeSource=explicit`,
          { headers: { 'x-user-id': 'visitor' } },
        );
        sockets.push(socket);
        await once(socket, 'open');
        return socket;
      };
      let text: WebSocket;
      if (order === 'parallel') {
        [text] = await Promise.all([connect('ws'), connect('voice')]);
      } else if (order === 'voice-first') {
        await connect('voice');
        await backend.started.promise;
        text = await connect('ws');
      } else {
        text = await connect('ws');
        await backend.started.promise;
        await connect('voice');
      }
      const peer = new RpcPeer(new WebSocketServerAdapter(text, { heartbeat: false }));
      const joined = Promise.withResolvers<unknown>();
      peer.onNotify((payload) => {
        if (isRecord(payload) && payload['method'] === 'session.joined') {
          joined.resolve(payload['params']);
        }
      });
      const acknowledged = once(text, 'message');
      const accepted = peer.ask(
        { method: 'message.send', content: 'Hello' },
        { timeout: 2_000, retry: false },
      );
      await backend.started.promise;
      const [frame] = await acknowledged;
      assert.equal(JSON.parse(frame.toString()).type, 'ACK');
      assert.deepEqual(observed, []);
      backend.release.resolve();
      await Promise.all([accepted, textStarted.promise, voicePrepared.promise]);
      assert.deepEqual(observed.sort(), ['text:fr-CA', 'voice:fr-CA']);
      const snapshot = await joined.promise;
      assert.ok(isRecord(snapshot) && typeof snapshot['connectionId'] === 'string');
      assert.deepEqual(snapshot['localization'], {
        catalogRevision: 'a'.repeat(64),
        locale: { messageLocale: 'fr-CA', formatLocale: 'fr-CA', source: 'explicit', revision: 1 },
      });
      assert.equal(sessions.get(key)?.presentationLocale.revision, 1);
    });
  }
});
