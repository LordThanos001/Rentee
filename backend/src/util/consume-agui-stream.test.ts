import { describe, it } from 'node:test';
import assert from 'node:assert';
import { consumeAguiStream } from './consume-agui-stream.ts';
import { AGUI_STREAM_METHOD, type AguiFrame } from '../../../shared/ws-protocol.ts';
import type { AguiEvent } from '../bl/agent/agent-library';
import type { AgentSession } from '../ws/agent-session';
import {
  reduceSurfaceEvent,
  surfacePreviewCleanupEvents,
  type ReducedSurface,
} from '../../vendor/agentplace-a2ui/surface-reduction.ts';
import { A2UI_EVENT_NAMES } from '../../vendor/agentplace-a2ui/event-names.ts';
import { serverMessages } from '../services/server-localization-messages.ts';

type BroadcastCall = { method: string; params: unknown };

function fakeSession(): {
  session: Pick<
    AgentSession,
    'sessionKey' | 'broadcast' | 'recordA2uiEvent' | 'pendingSurfaceCleanup'
  >;
  calls: BroadcastCall[];
  recorded: AguiEvent[];
} {
  const calls: BroadcastCall[] = [];
  const recorded: AguiEvent[] = [];
  const surfaces = new Map<string, ReducedSurface>();
  const session = {
    sessionKey: 'sess-1',
    broadcast: (message: BroadcastCall) => {
      calls.push(message);
    },
    recordA2uiEvent: (event: AguiEvent, responseId?: string) => {
      recorded.push(event);
      if (event.type === 'CUSTOM')
        reduceSurfaceEvent(surfaces, event.name, event.value, responseId);
    },
    pendingSurfaceCleanup: (responseId: string) =>
      surfacePreviewCleanupEvents(surfaces.values(), responseId),
  };
  return { session, calls, recorded };
}

async function* streamOf(events: AguiEvent[]): AsyncGenerator<AguiEvent> {
  for (const ev of events) {
    yield ev;
  }
}

describe('consumeAguiStream', () => {
  it('discards only unfinished previews before terminal and ignores later chunks', async () => {
    const { session, calls } = fakeSession();
    const events: AguiEvent[] = [
      {
        type: 'CUSTOM',
        name: A2UI_EVENT_NAMES.createSurface,
        value: { surfaceId: 'preview', catalogId: 'test', previewToolCallId: 'tool-preview' },
      },
      {
        type: 'CUSTOM',
        name: A2UI_EVENT_NAMES.createSurface,
        value: { surfaceId: 'accepted', catalogId: 'test' },
      },
      { type: 'RUN_FINISHED', x: { status: 'aborted' } },
      {
        type: 'CUSTOM',
        name: A2UI_EVENT_NAMES.updateComponents,
        value: { surfaceId: 'preview', previewToolCallId: 'tool-preview', components: [] },
      },
    ];
    await consumeAguiStream(session, streamOf(events), 'response');
    assert.equal(calls.length, 4);
    assert.deepStrictEqual(calls[2].params, {
      responseId: 'response',
      event: {
        type: 'CUSTOM',
        name: A2UI_EVENT_NAMES.deleteSurface,
        value: { surfaceId: 'preview', previewToolCallId: 'tool-preview' },
      },
    });
    assert.deepStrictEqual(calls[3].params, {
      responseId: 'response',
      event: { type: 'RUN_FINISHED', x: { status: 'aborted' } },
    });
  });

  it('cleans unfinished previews when iteration throws without a terminal', async () => {
    const { session, calls } = fakeSession();
    async function* broken(): AsyncGenerator<AguiEvent> {
      yield {
        type: 'CUSTOM',
        name: A2UI_EVENT_NAMES.createSurface,
        value: { surfaceId: 'preview', catalogId: 'test', previewToolCallId: 'tool-preview' },
      };
      throw new Error('transport failed');
    }
    await consumeAguiStream(session, broken(), 'response');
    assert.deepStrictEqual(calls.at(-2)?.params, {
      responseId: 'response',
      event: {
        type: 'CUSTOM',
        name: A2UI_EVENT_NAMES.deleteSurface,
        value: { surfaceId: 'preview', previewToolCallId: 'tool-preview' },
      },
    });
  });
  it('broadcasts every event on the agui channel inside a responseId frame', async () => {
    const { session, calls, recorded } = fakeSession();
    const events: AguiEvent[] = [
      { type: 'RUN_STARTED', runId: 'r1' },
      { type: 'TEXT_MESSAGE_CHUNK', messageId: 'm1', delta: 'hi', role: 'assistant' },
      { type: 'RUN_FINISHED', x: { status: 'ok' } },
    ];

    await consumeAguiStream(session, streamOf(events), 'resp-42');

    assert.strictEqual(calls.length, 3);
    // every event is offered to the session's surface reduction (resync source)
    assert.strictEqual(recorded.length, 3);
    assert.ok(calls.every((c) => c.method === AGUI_STREAM_METHOD));
    const frames = calls.map((c) => c.params as AguiFrame<AguiEvent>);
    assert.ok(frames.every((f) => f.responseId === 'resp-42'));
    assert.strictEqual(frames[0].event.type, 'RUN_STARTED');
    assert.strictEqual(frames[2].event.type, 'RUN_FINISHED');
  });

  it('does not throw when the stream errors mid-iteration', async () => {
    const { session, calls } = fakeSession();
    async function* boom(): AsyncGenerator<AguiEvent> {
      yield { type: 'RUN_STARTED', runId: 'r1' };
      throw new Error('stream died');
    }

    await consumeAguiStream(session, boom(), 'resp-1');

    assert.strictEqual(calls.length, 2);
    assert.strictEqual((calls[0].params as AguiFrame<AguiEvent>).responseId, 'resp-1');
    assert.deepStrictEqual(calls[1].params, {
      responseId: 'resp-1',
      event: { type: 'RUN_ERROR', message: serverMessages.requestFailed.defaultMessage },
    });
  });

  it('reports normal iterator exhaustion without a terminal as interrupted, not successful', async () => {
    const { session, calls } = fakeSession();
    await consumeAguiStream(session, streamOf([]), 'response');
    assert.deepStrictEqual(calls[0].params, {
      responseId: 'response',
      event: { type: 'RUN_ERROR', message: serverMessages.requestFailed.defaultMessage },
    });
  });
});
