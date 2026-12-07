import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MessageProcessor } from './message-processor.ts';
import { AgentSession } from './agent-session.ts';
import { applyMemoriesEvent } from './voice-gateway.ts';
import { RpcPeer } from '../../vendor/agentplace-transport/RpcPeer.ts';
import {
  CancelableStream,
  StateTree,
  InMemoryStateBackend,
  type AgentContent,
  type AgentRunOutcome,
} from '../bl/agent/agent-library.ts';
import type { MemoryEntry } from '../types.ts';

const SESSION_KEY = 'visitor-session';
const PRESENTATION = 'Render answers as surfaces for Probe Bistro.';
const MEMORIES: MemoryEntry[] = [
  { id: 'm1', summary: 'Prefers vegetarian dishes', timestamp: 1_700_000_000_000 },
];

interface ReceivedInputs {
  presentation: string | undefined;
  memories: MemoryEntry[] | undefined;
}

async function flush() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function* emptyEvents() {}

/** A state backend that records every path written to it. */
class RecordingStateBackend extends InMemoryStateBackend {
  readonly writtenPaths: string[] = [];

  override async set<T>(path: string, value: T): Promise<void> {
    this.writtenPaths.push(path);
    await super.set(path, value);
  }
}

function createSession(): AgentSession {
  return new AgentSession({
    sessionKey: SESSION_KEY,
    configId: 'config',
    userId: 'user',
    ttlMs: 60_000,
  });
}

/** One live session shell: its own session, state tree and processor over a state backend. */
function shell(
  received: ReceivedInputs[],
  contents: string[] = [],
  backend = new RecordingStateBackend(),
) {
  const tree = new StateTree(backend);
  const session = createSession();
  const processor = new MessageProcessor({
    container: {
      getAgentState: () => tree,
      createMessagingService: () => ({
        async sendMessage(params) {
          if (typeof params.message.content === 'string') {
            contents.push(params.message.content);
          }
          received.push({ presentation: params.presentation, memories: params.memories });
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
  async function send(params: Record<string, unknown>): Promise<void> {
    const result = await processor.handleMessageSend(peer, 'browser', session, params);
    assert.equal(result.accepted, true);
    await flush();
    await flush();
  }
  return { backend, session, processor, peer, send };
}

function typed(content: string): Record<string, unknown> {
  return { content, presentation: PRESENTATION, memoryBank: MEMORIES };
}

function voice(content: string): Record<string, unknown> {
  return { content, metadata: { channel: 'voice' } };
}

describe('MessageProcessor session-remembered turn inputs', () => {
  it('gives a voice turn the presentation and memory bank of the typed turn before it', async () => {
    const received: ReceivedInputs[] = [];
    const { send } = shell(received);

    await send(typed('Hello'));
    await send(voice('What are your opening hours?'));

    assert.deepEqual(received, [
      { presentation: PRESENTATION, memories: MEMORIES },
      { presentation: PRESENTATION, memories: MEMORIES },
    ]);
  });

  it('gives a voice turn the notes a voice attachment reported before any typed message', async () => {
    const received: ReceivedInputs[] = [];
    const { session, send } = shell(received);

    applyMemoriesEvent({ type: 'voice.initialize', memories: MEMORIES }, session, null);
    await send(voice('Do you remember me?'));

    assert.deepEqual(received, [{ presentation: undefined, memories: MEMORIES }]);
  });

  it('ignores a voice memories event that is not a memory list', async () => {
    const received: ReceivedInputs[] = [];
    const { session, send } = shell(received);

    await send(typed('Hello'));
    applyMemoriesEvent({ type: 'voice.initialize', memories: [{ id: 'm1' }] }, session, null);
    await send(voice('Still me?'));

    assert.deepEqual(received[1], { presentation: PRESENTATION, memories: MEMORIES });
  });

  it('clears the presentation when a browser message sends an empty one', async () => {
    const received: ReceivedInputs[] = [];
    const { send } = shell(received);

    await send(typed('Hello'));
    await send({ content: 'Plain text please', presentation: '' });
    await send(voice('And now?'));

    assert.deepEqual(received.slice(1), [
      { presentation: undefined, memories: MEMORIES },
      { presentation: undefined, memories: MEMORIES },
    ]);
  });

  it('replaces the remembered memory bank with the one a message carries, even when empty', async () => {
    const received: ReceivedInputs[] = [];
    const { send } = shell(received);

    await send(typed('Hello'));
    await send({ content: 'Forget me', memoryBank: [] });
    await send(voice('Who am I?'));

    assert.deepEqual(received.slice(1), [
      { presentation: PRESENTATION, memories: [] },
      { presentation: PRESENTATION, memories: [] },
    ]);
  });

  it('keeps the remembered inputs out of agent state', async () => {
    const received: ReceivedInputs[] = [];
    const { backend, session, send } = shell(received);

    await send(typed('Hello'));
    applyMemoriesEvent({ type: 'voice.initialize', memories: [] }, session, null);
    await send(voice('Anything stored?'));

    assert.deepEqual(
      backend.writtenPaths.filter((path) => path.startsWith(`/sessions/${SESSION_KEY}`)),
      [],
    );
    assert.equal(received.length, 2);
  });

  it('admits a voice turn sent while the typed turn is starting in arrival order with its inputs', async () => {
    const received: ReceivedInputs[] = [];
    const contents: string[] = [];
    const { session, processor, peer } = shell(received, contents);

    const first = processor.handleMessageSend(peer, 'browser', session, typed('Hello'));
    const second = processor.handleMessageSend(peer, 'voice', session, voice('Opening hours?'));
    assert.equal((await first).accepted, true);
    assert.equal((await second).queued, true);
    for (let tick = 0; tick < 5; tick++) {
      await flush();
    }

    assert.deepEqual(contents, ['Hello', 'Opening hours?']);
    assert.deepEqual(received[1], { presentation: PRESENTATION, memories: MEMORIES });
  });

  it('starts a recreated session shell without remembered inputs, so its first voice turn runs without them until the browser sends them again', async () => {
    const backend = new RecordingStateBackend();
    const received: ReceivedInputs[] = [];

    await shell(received, [], backend).send(typed('Hello'));
    await shell(received, [], backend).send(voice('Still there?'));

    assert.deepEqual(received[1], { presentation: undefined, memories: undefined });
  });
});
