import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { NarrationStore } from './NarrationStore.ts';
import { A2uiSurfaceStore } from '../state/A2uiSurfaceStore.ts';
import { AguiClientConsumer } from '../messaging/AguiClientConsumer.ts';
import { A2UI_EVENT_NAMES } from '../../../../vendor/agentplace-a2ui/event-names.ts';
import {
  aguiEvent,
  AGUI_CUSTOM_EVENT_NAMES,
} from '../../../../vendor/agent-library/agui/events.ts';
import {
  ContentType,
  createToolContent,
  type ComponentContent,
} from '../../../../vendor/agent-library/types/content.ts';

function start(store: NarrationStore, responseId = 'response-1'): void {
  store.handle(aguiEvent.runStarted({ runId: 'provider-' + responseId }), responseId);
}

test('component-less live progress reaches the line directly from the existing event', () => {
  const store = new NarrationStore();
  start(store);
  store.handle(
    aguiEvent.custom(AGUI_CUSTOM_EVENT_NAMES.toolPhase, {
      toolCallId: 'custom',
      toolName: 'private-implementation',
      state: 'output-pending',
      props: { secret: 'private-payload' },
      progress: { text: 'Checked three available appointments.' },
    }),
    'response-1',
  );
  assert.deepEqual(store.line, { kind: 'authored', text: 'Checked three available appointments.' });
  assert.equal(store.detail, null);
  assert.doesNotMatch(JSON.stringify(store.current), /private-/);
});

test('search context arrives while work runs and returned sources do not finish the run', () => {
  const store = new NarrationStore();
  start(store);
  store.handle(
    aguiEvent.custom(AGUI_CUSTOM_EVENT_NAMES.toolPhase, {
      toolCallId: 'search',
      state: 'output-pending',
      activityKind: 'search',
      props: { currentSearch: 'Home heating grants' },
    }),
    'response-1',
  );
  assert.deepEqual(store.line, { kind: 'message', message: 'lookingUp' });
  assert.deepEqual(store.detail, { kind: 'authored', text: 'Home heating grants' });
  store.handle(
    aguiEvent.toolCallResult({
      toolCallId: 'search',
      toolCallName: 'private-search',
      x: {
        activityKind: 'search',
        props: {
          sources: [
            { url: 'https://example.com/one' },
            { url: 'https://example.com/two' },
            { url: 'https://example.org/three' },
            { url: 'https://example.net/four' },
            { url: 'https://user:secret@example.edu/' },
          ],
        },
      },
    }),
    'response-1',
  );
  assert.deepEqual(store.line, { kind: 'message', message: 'working' });
  assert.deepEqual(store.detail, { kind: 'authored', text: 'example.com, example.org' });
  assert.equal(store.current?.state, 'running');
  store.handle(aguiEvent.runFinished({ status: 'ok' }), 'response-1');
  assert.equal(store.line, null);
  assert.equal(store.detail, null);
});

test('a returned public fact remains context, not a still-running operation', () => {
  const store = new NarrationStore();
  start(store);
  store.handle(
    aguiEvent.toolCallResult({
      toolCallId: 'file',
      toolCallName: 'private-file-reader',
      x: { progress: { text: 'Read your document.' } },
    }),
    'response-1',
  );
  assert.deepEqual(store.line, { kind: 'message', message: 'working' });
  assert.deepEqual(store.detail, { kind: 'authored', text: 'Read your document.' });
  assert.equal(store.current?.tools[0].state, 'returned');
});

test('context follows the active operation without borrowing unrelated results', () => {
  const store = new NarrationStore();
  start(store);
  store.handle(
    aguiEvent.toolCallResult({
      toolCallId: 'first',
      toolCallName: 'private-file-reader',
      x: { progress: { text: 'Read your document.' } },
    }),
    'response-1',
  );
  for (const activityKind of ['image', 'computation', 'service', undefined] as const) {
    store.handle(
      aguiEvent.custom(AGUI_CUSTOM_EVENT_NAMES.toolPhase, {
        toolCallId: `next-${activityKind ?? 'custom'}`,
        state: 'output-pending',
        activityKind,
      }),
      'response-1',
    );
    assert.equal(store.detail, null);
  }
  start(store, 'response-2');
  assert.equal(store.detail, null);
});

test('failure, cancellation and disconnect never keep progress active', () => {
  for (const terminal of ['failure', 'stop', 'disconnect'] as const) {
    const store = new NarrationStore();
    start(store);
    store.handle(
      aguiEvent.custom(AGUI_CUSTOM_EVENT_NAMES.toolPhase, {
        toolCallId: 'work',
        state: 'output-pending',
        progress: { text: 'Processed your document.' },
      }),
      'response-1',
    );
    if (terminal === 'disconnect') {
      store.disconnect();
    } else if (terminal === 'stop') {
      store.handle(aguiEvent.runFinished({ status: 'aborted' }), 'response-1');
    } else {
      store.handle(aguiEvent.runError('Failed'), 'response-1');
    }
    assert.equal(store.line, null);
    assert.equal(store.detail, null);
  }
});

test('an operation failure drops its context while the agent can recover', () => {
  const store = new NarrationStore();
  start(store);
  store.handle(
    aguiEvent.custom(AGUI_CUSTOM_EVENT_NAMES.toolPhase, {
      toolCallId: 'work',
      state: 'output-pending',
      progress: { text: 'Processed your document.' },
    }),
    'response-1',
  );
  store.handle(
    aguiEvent.toolCallResult({
      toolCallId: 'work',
      toolCallName: 'private-tool',
      x: { isError: true },
    }),
    'response-1',
  );
  assert.deepEqual(store.line, { kind: 'message', message: 'working' });
  assert.equal(store.detail, null);
});

for (const resultFirst of [false, true]) {
  test(`accepted surface application is correlated to the exact call (result first: ${resultFirst})`, () => {
    const store = new NarrationStore();
    const surfaces = new A2uiSurfaceStore();
    const consumer = new AguiClientConsumer(
      () => {},
      undefined,
      (name, value, responseId) => {
        if (surfaces.applySurfaceEvent(name, value, responseId)) {
          store.handleAppliedSurface(name, value, responseId);
        }
      },
      (event, responseId) => store.handle(event, responseId),
    );
    const responseId = 'platform-response';
    const send = (event: Parameters<NarrationStore['handle']>[0]) =>
      consumer.consume({ responseId, event });
    send(aguiEvent.runStarted({ runId: 'provider-run' }));
    send(
      aguiEvent.toolCallStart({
        toolCallId: 'render-a',
        toolCallName: 'RenderOverview',
        x: { componentName: 'Surface' },
      }),
    );
    send(
      aguiEvent.toolCallStart({
        toolCallId: 'render-b',
        toolCallName: 'RenderOverview',
        x: { componentName: 'Surface' },
      }),
    );
    const result = aguiEvent.toolCallResult({
      toolCallId: 'render-a',
      toolCallName: 'RenderOverview',
      x: { componentName: 'Surface', props: { surfaceId: 'page' } },
    });
    const value = {
      surfaceId: 'page',
      toolCallId: 'render-a',
      components: [{ id: 'root', component: 'TextBlock', body: 'Hello' }],
    };
    if (resultFirst) send(result);
    assert.equal(store.current?.tools[0].surfaceApplied, undefined);
    // Unknown-surface and provisional frames must not acknowledge accepted application.
    send(aguiEvent.custom(A2UI_EVENT_NAMES.updateComponents, value));
    send(
      aguiEvent.custom(A2UI_EVENT_NAMES.createSurface, {
        surfaceId: 'page',
        catalogId: 'catalog',
        previewToolCallId: 'render-a',
      }),
    );
    send(
      aguiEvent.custom(A2UI_EVENT_NAMES.updateComponents, {
        ...value,
        previewToolCallId: 'render-a',
      }),
    );
    assert.equal(store.current?.tools[0].surfaceApplied, undefined);
    send(
      aguiEvent.custom(A2UI_EVENT_NAMES.createSurface, { surfaceId: 'page', catalogId: 'catalog' }),
    );
    send(
      aguiEvent.custom(A2UI_EVENT_NAMES.updateComponents, {
        ...value,
        components: [{ id: 'root' }],
      }),
    );
    assert.equal(store.current?.tools[0].surfaceApplied, undefined);
    send(aguiEvent.custom(A2UI_EVENT_NAMES.updateComponents, value));
    if (!resultFirst) send(result);
    assert.equal(store.current?.tools[0].surfaceApplied, true);
    assert.equal(store.current?.tools[0].surfaceId, 'page');
    assert.equal(store.current?.tools[1].surfaceApplied, undefined);
    // Replaying accepted content after clearing activity cannot invent a successful operation.
    store.reset();
    send(aguiEvent.custom(A2UI_EVENT_NAMES.updateComponents, value));
    assert.equal(store.runs.size, 0);
  });
}

test('action order stays at first observation when sparse parallel calls return out of order', () => {
  const store = new NarrationStore();
  start(store);
  for (const toolCallId of ['first', 'second']) {
    store.handle(
      aguiEvent.custom(AGUI_CUSTOM_EVENT_NAMES.toolPhase, {
        toolCallId,
        activityKind: 'service',
        state: 'output-pending',
      }),
      'response-1',
    );
  }
  const first = store.current?.tools[0];
  const second = store.current?.tools[1];
  assert.ok(first);
  assert.ok(second);
  assert.deepEqual(
    store.current?.tools.map((tool) => tool.state),
    ['running', 'running'],
  );
  store.handle(
    aguiEvent.toolCallResult({ toolCallId: 'second', toolCallName: 'private-service' }),
    'response-1',
  );
  assert.strictEqual(store.current?.tools[0], first);
  assert.strictEqual(store.current?.tools[1], second);
  assert.deepEqual(
    store.current?.tools.map((tool) => tool.state),
    ['running', 'returned'],
  );
  assert.deepEqual(
    store.current?.tools.map((tool) => tool.toolCallId),
    ['first', 'second'],
  );
  store.handle(
    aguiEvent.toolCallResult({ toolCallId: 'first', toolCallName: 'private-service' }),
    'response-1',
  );
  assert.strictEqual(store.current?.tools[0], first);
  assert.strictEqual(store.current?.tools[1], second);
  assert.deepEqual(
    store.current?.tools.map((tool) => tool.state),
    ['returned', 'returned'],
  );
});

test('automatic categories and lifecycle need no component, description or progress', () => {
  const store = new NarrationStore();
  start(store);
  const kinds = ['search', 'image', 'service', 'computation', undefined] as const;
  for (const [index, activityKind] of kinds.entries()) {
    const toolCallId = `call-${index}`;
    store.handle(
      aguiEvent.toolCallStart({
        toolCallId,
        toolCallName: 'unrelated-private-name',
        x: { activityKind },
      }),
      'response-1',
    );
    store.handle(
      aguiEvent.custom(AGUI_CUSTOM_EVENT_NAMES.toolPhase, {
        toolCallId,
        activityKind,
        state: 'output-pending',
      }),
      'response-1',
    );
    assert.equal(store.current?.tools[index].state, 'running');
    store.handle(
      aguiEvent.toolCallResult({
        toolCallId,
        toolCallName: 'unrelated-private-name',
        x: { activityKind },
      }),
      'response-1',
    );
    assert.equal(store.current?.tools[index].state, 'returned');
    assert.equal(store.current?.tools[index].kind, activityKind ?? 'tool');
    assert.equal(store.current?.tools[index].commentary, undefined);
  }
  assert.doesNotMatch(JSON.stringify(store.current), /unrelated-private-name/);
});

test('unrecognized activity metadata cannot become visitor-facing text', () => {
  const store = new NarrationStore();
  start(store);
  store.handle(
    aguiEvent.custom(AGUI_CUSTOM_EVENT_NAMES.toolPhase, {
      toolCallId: 'unsafe',
      state: 'output-pending',
      activityKind: 'private-token',
    }),
    'response-1',
  );
  assert.equal(store.current?.tools[0].kind, 'tool');
  assert.doesNotMatch(JSON.stringify(store.current), /private-token/);
});

test('custom tools retain bounded public notes without exposing private payloads or inventing completion', () => {
  const store = new NarrationStore();
  start(store);
  store.handle(
    aguiEvent.custom(AGUI_CUSTOM_EVENT_NAMES.toolPhase, {
      toolCallId: 'custom',
      state: 'output-pending',
    }),
    'response-1',
  );
  const text = `Checked the available appointments. ${'More context. '.repeat(50)}`;
  store.handleToolPart(
    createToolContent({
      messageId: 'custom',
      responseId: 'response-1',
      tool: { name: 'private-tool-name' },
      content: { token: 'private-payload', description: 'private-description' },
      progress: { text },
    }),
  );
  assert.equal(store.current?.tools[0].kind, 'tool');
  assert.equal(store.current?.tools[0].state, 'running');
  assert.deepEqual(store.current?.tools[0].commentary, {
    kind: 'authored',
    text: text.slice(0, 500),
  });
  assert.doesNotMatch(JSON.stringify(store.current), /private-/);
});

test('late public notes cannot turn a failed or unconfirmed operation into success', () => {
  for (const failed of [true, false]) {
    const store = new NarrationStore();
    start(store);
    tool(store);
    if (failed) {
      store.handle(
        aguiEvent.toolCallResult({
          toolCallId: 'tool-1',
          toolCallName: 'private-tool',
          x: { isError: true },
        }),
        'response-1',
      );
    }
    store.handle(aguiEvent.runFinished({ status: 'ok' }), 'response-1');
    store.handleToolPart(
      createToolContent({
        messageId: 'tool-1',
        responseId: 'response-1',
        tool: { name: 'private-tool' },
        content: undefined,
        progress: { text: 'Your appointment is ready.' },
      }),
    );
    assert.equal(store.current?.tools[0].state, failed ? 'failed' : 'unconfirmed');
    assert.deepEqual(store.current?.tools[0].commentary, {
      kind: 'authored',
      text: 'Your appointment is ready.',
    });
    assert.equal(store.current?.tools[0].narration, undefined);
  }
});

test('component-less search exposes only curated subjects and bounded safe sources', () => {
  const store = new NarrationStore();
  start(store);
  store.handle(
    aguiEvent.toolCallResult({
      toolCallId: 'search-result',
      toolCallName: 'search',
      x: {
        activityKind: 'search',
        props: {
          currentSearch: 'Insulation options',
          sources: [
            { url: 'https://example.com/guide', title: 'Home insulation' },
            { url: 'javascript:alert(1)', title: 'Unsafe' },
            { url: 'https://secret:password@example.com/private', title: 'Private' },
          ],
          raw: 'private metadata',
        },
      },
    }),
    'response-1',
  );
  assert.deepEqual(store.current?.tools[0].sources, [
    { url: 'https://example.com/guide', title: 'Home insulation' },
  ]);
  assert.deepEqual(store.current?.tools[0].subjects, ['Insulation options']);
  assert.equal(store.current?.tools[0].state, 'returned');
  assert.equal(store.current?.tools[0].kind, 'search');
  assert.doesNotMatch(JSON.stringify(store.current), /private|Unsafe|password/);
});

test('image preview requires a returned image operation and curated HTTPS URL', () => {
  const store = new NarrationStore();
  start(store);
  const cases = [
    { url: 'https://cdn.example.com/generated.png', kind: 'image', error: false, visible: true },
    { url: 'https://cdn.example.com/generated.png', kind: 'tool', error: false, visible: false },
    { url: 'https://cdn.example.com/generated.png', kind: 'image', error: true, visible: false },
    {
      url: 'https://secret:password@example.com/image',
      kind: 'image',
      error: false,
      visible: false,
    },
    { url: 'javascript:alert(1)', kind: 'image', error: false, visible: false },
    { url: 'data:image/svg+xml,unsafe', kind: 'image', error: false, visible: false },
    { url: 'http://example.com/image', kind: 'image', error: false, visible: false },
    { url: 'invalid', kind: 'image', error: false, visible: false },
    { url: `https://example.com/${'x'.repeat(2048)}`, kind: 'image', error: false, visible: false },
  ] as const;
  for (const [index, item] of cases.entries()) {
    store.handle(
      aguiEvent.toolCallResult({
        toolCallId: `image-${index}`,
        toolCallName: 'image',
        x: {
          activityKind: item.kind === 'tool' ? undefined : item.kind,
          isError: item.error,
          props: { imageUrl: item.url, prompt: 'private input' },
        },
      }),
      'response-1',
    );
    assert.equal(store.current?.tools[index].imageUrl, item.visible ? item.url : undefined);
    assert.equal(store.current?.tools[index].state, item.error ? 'failed' : 'returned');
  }
  assert.doesNotMatch(JSON.stringify(store.current), /private input|password|javascript/);
});

test('actual result can precede its final projected note without losing the note or restarting activity', () => {
  const store = new NarrationStore();
  start(store);
  tool(store);
  store.handle(
    aguiEvent.toolCallResult({ toolCallId: 'tool-1', toolCallName: 'Research' }),
    'response-1',
  );
  const part = researchPart('output-available');
  part.progress = { text: 'Found three sources.' };
  store.handleToolPart(part);
  assert.deepEqual(store.current?.tools[0].commentary, {
    kind: 'authored',
    text: 'Found three sources.',
  });
  assert.equal(store.current?.tools[0].narration, undefined);
  assert.equal(store.current?.tools[0].state, 'returned');
});

test('research subjects are bounded public data, distinct from optional commentary', () => {
  const store = new NarrationStore();
  start(store);
  tool(store);
  const part = researchPart('output-pending');
  part.props = {
    searches: ['heat pumps', 'insulation', 'heat pumps'],
    currentSearch: 'insulation',
  };
  store.handleToolPart(part);
  assert.deepEqual(store.current?.tools[0].subjects, ['heat pumps', 'insulation']);
  part.props = { searches: Array.from({ length: 20 }, (_, i) => `${i} ${'x'.repeat(300)}`) };
  store.handleToolPart(part);
  assert.equal(store.current?.tools[0].subjects?.length, 10);
  assert.ok(store.current?.tools[0].subjects?.every((subject) => subject.length <= 200));
  part.props = { currentSearch: 'Latest search after the limit' };
  store.handleToolPart(part);
  assert.equal(store.current?.tools[0].subjects?.at(-1), 'Latest search after the limit');
  assert.equal(store.current?.tools[0].subjects?.length, 10);
});

function tool(store: NarrationStore, id = 'tool-1', componentName?: string): void {
  store.handle(
    aguiEvent.toolCallStart({
      toolCallId: id,
      toolCallName: 'RenderEmailRecordsSearch',
      x: { componentName },
    }),
    'response-1',
  );
}

test('names do not imply execution, business success, or a render', () => {
  const store = new NarrationStore();
  start(store);
  tool(store);
  assert.deepEqual(store.line, { kind: 'message', message: 'preparingTool' });
  assert.equal(store.current?.tools[0].kind, 'tool');
  store.handle(aguiEvent.toolCallEnd({ toolCallId: 'tool-1' }), 'response-1');
  assert.equal(store.current?.tools[0].state, 'preparing');
});

test('Surface metadata selects interface wording, not the tool name', () => {
  const store = new NarrationStore();
  start(store);
  tool(store, 'tool-1', 'Surface');
  assert.deepEqual(store.line, { kind: 'message', message: 'screenReady' });
  store.handle(
    aguiEvent.toolCallResult({ toolCallId: 'tool-1', toolCallName: 'RenderTextBlock' }),
    'response-1',
  );
  assert.equal(store.current?.tools[0].state, 'returned');
  assert.deepEqual(store.line, { kind: 'message', message: 'working' });
  store.handle(aguiEvent.runFinished({ status: 'ok' }), 'response-1');
  assert.equal(store.line, null);
  assert.equal(store.current?.tools[0].state, 'returned');
});

test('parallel operations settle independently and duplicate arguments do not regress execution', () => {
  const store = new NarrationStore();
  start(store);
  tool(store, 'a');
  tool(store, 'b');
  store.handle(
    aguiEvent.custom(AGUI_CUSTOM_EVENT_NAMES.toolPhase, {
      toolCallId: 'b',
      state: 'output-pending',
    }),
    'response-1',
  );
  store.handle(aguiEvent.toolCallEnd({ toolCallId: 'b' }), 'response-1');
  store.handle(aguiEvent.toolCallResult({ toolCallId: 'a', toolCallName: 'A' }), 'response-1');
  assert.deepEqual(
    store.current?.tools.map((entry) => entry.state),
    ['returned', 'running'],
  );
});

test('error results remain failures after a successful outer run', () => {
  const store = new NarrationStore();
  start(store);
  tool(store);
  store.handle(
    aguiEvent.toolCallResult({
      toolCallId: 'tool-1',
      toolCallName: 'Tool',
      x: { isError: true, errorMessage: 'private diagnostic' },
    }),
    'response-1',
  );
  store.handle(aguiEvent.runFinished({ status: 'ok' }), 'response-1');
  assert.equal(store.current?.tools[0].state, 'failed');
  assert.doesNotMatch(JSON.stringify(store.current), /private diagnostic/);
});

for (const terminal of [
  aguiEvent.runFinished({ status: 'ok' }),
  aguiEvent.runFinished({ status: 'aborted' }),
  aguiEvent.runError('failure'),
]) {
  test('missing or retry-suppressed result is unconfirmed at ' + JSON.stringify(terminal), () => {
    const store = new NarrationStore();
    start(store);
    tool(store);
    store.handle(terminal, 'response-1');
    assert.equal(store.line, null);
    assert.equal(store.current?.tools[0].state, 'unconfirmed');
  });
}

test('a late old terminal does not clear current work; tool IDs are response-scoped', () => {
  const store = new NarrationStore();
  start(store);
  tool(store);
  start(store, 'response-2');
  store.handle(
    aguiEvent.toolCallStart({ toolCallId: 'tool-1', toolCallName: 'Other' }),
    'response-2',
  );
  store.handle(aguiEvent.runFinished({ status: 'aborted' }), 'response-1');
  assert.equal(store.current?.responseId, 'response-2');
  assert.equal(store.current?.tools[0].state, 'preparing');
  assert.notEqual(store.line, null);
});

function researchPart(state: 'output-pending' | 'output-available'): ComponentContent {
  return {
    type: ContentType.Component,
    responseId: 'response-1',
    messageId: 'tool-1',
    componentName: 'DeepResearch',
    props: { currentSearch: 'brake suppliers', searchCount: 3, sources: [{}, {}] },
    streaming: { toolName: 'DeepResearch', toolCallId: 'tool-1', state },
  };
}

test('known process progress remains localized; explicit visitor-facing facts take precedence', () => {
  const store = new NarrationStore();
  start(store);
  tool(store);
  store.handleToolPart(researchPart('output-pending'));
  assert.deepEqual(store.line, {
    kind: 'message',
    message: 'researching',
    values: { currentSearch: 'brake suppliers' },
  });
  const part = researchPart('output-pending');
  part.progress = { text: 'Found three available times' };
  store.handleToolPart(part);
  assert.deepEqual(store.line, { kind: 'authored', text: 'Found three available times' });
});

test('synthetic or restored component completion is never operation-success evidence', () => {
  const store = new NarrationStore();
  start(store);
  tool(store);
  store.handleToolPart(researchPart('output-available'));
  assert.equal(store.current?.tools[0].state, 'preparing');
  store.handle(aguiEvent.runFinished({ status: 'ok' }), 'response-1');
  store.handleToolPart(researchPart('output-available'));
  assert.equal(store.current?.tools[0].state, 'unconfirmed');
  assert.equal(store.line, null);
});

test('disconnection leaves uncertain outcomes which authoritative late results can resolve', () => {
  const store = new NarrationStore();
  start(store);
  tool(store);
  store.disconnect();
  assert.equal(store.current?.state, 'unconfirmed');
  assert.equal(store.current?.tools[0].state, 'unconfirmed');
  store.handle(
    aguiEvent.toolCallResult({ toolCallId: 'tool-1', toolCallName: 'Tool' }),
    'response-1',
  );
  store.handle(aguiEvent.runFinished({ status: 'ok' }), 'response-1');
  assert.equal(store.current?.tools[0].state, 'returned');
  assert.equal(store.current?.state, 'finished');
});

test('result observations never retain raw inputs, output, tool names or error messages', () => {
  const store = new NarrationStore();
  start(store);
  store.handle(
    aguiEvent.toolCallResult({
      toolCallId: 'tool-1',
      toolCallName: 'secret-name',
      x: {
        input: { token: 'secret-input' },
        props: { token: 'secret-output' },
        fallbackText: 'secret-fallback',
      },
    }),
    'response-1',
  );
  assert.doesNotMatch(JSON.stringify(store.current), /secret-/);
  assert.equal(store.current?.tools[0].state, 'returned');
});

test('bounds session activity, retains actual parent metadata, and resets with session', () => {
  const store = new NarrationStore();
  for (let i = 0; i < 25; i++) {
    start(store, 'response-' + i);
  }
  assert.equal(store.runs.size, 20);
  store.handle(aguiEvent.runStarted({ runId: 'child', parentRunId: 'parent' }), 'child-response');
  assert.equal(store.current?.parentRunId, 'parent');
  assert.equal(store.current?.runId, 'child');
  for (let i = 0; i < 105; i++) {
    store.handle(
      aguiEvent.toolCallStart({ toolCallId: 'tool-' + i, toolCallName: 'Tool' }),
      'child-response',
    );
  }
  assert.equal(store.current?.tools.length, 100);
  assert.equal(store.current?.truncated, true);
  store.reset();
  assert.equal(store.runs.size, 0);
  assert.equal(store.current, undefined);
});

test('retains visitor-facing commentary without retaining a stale current status', () => {
  const store = new NarrationStore();
  start(store);
  tool(store);
  const part = researchPart('output-pending');
  part.progress = { text: 'Checking available sources' };
  store.handleToolPart(part);
  store.handle(
    aguiEvent.toolCallResult({ toolCallId: 'tool-1', toolCallName: 'Tool' }),
    'response-1',
  );
  assert.deepEqual(store.current?.tools[0].commentary, {
    kind: 'authored',
    text: 'Checking available sources',
  });
  assert.equal(store.current?.tools[0].narration, undefined);
  assert.deepEqual(store.line, { kind: 'message', message: 'working' });
});

test('only the visitor-facing research contract contributes bounded safe source links', () => {
  const store = new NarrationStore();
  start(store);
  tool(store);
  const part = researchPart('output-pending');
  part.props.sources = [
    { url: 'javascript:alert(1)', title: 'Unsafe' },
    { url: 'https://user:password@example.com' },
    { url: 'https://example.com/report', title: 'Evidence', secret: 'not-for-ui' },
    { url: 'https://example.com/report', title: 'Duplicate' },
    ...Array.from({ length: 20 }, (_, i) => ({ url: `https://example.com/${i}` })),
  ];
  store.handleToolPart(part);
  assert.equal(store.current?.tools[0].kind, 'research');
  assert.equal(store.current?.tools[0].sources?.length, 10);
  assert.deepEqual(store.current?.tools[0].sources?.[0], {
    url: 'https://example.com/report',
    title: 'Evidence',
  });
  assert.doesNotMatch(JSON.stringify(store.current), /password|javascript|not-for-ui/);
  tool(store, 'unknown');
  store.handle(
    aguiEvent.toolCallResult({
      toolCallId: 'unknown',
      toolCallName: 'Search',
      x: { props: part.props },
    }),
    'response-1',
  );
  assert.equal(store.current?.tools[1].sources, undefined);
});

test('surface navigation requires actual successful result props, not streamed arguments', () => {
  const store = new NarrationStore();
  start(store);
  tool(store, 'surface', 'Surface');
  store.handle(
    aguiEvent.toolCallEnd({
      toolCallId: 'surface',
      x: { componentName: 'Surface', props: { surfaceId: 'preview' } },
    }),
    'response-1',
  );
  assert.equal(store.current?.tools[0].surfaceId, undefined);
  store.handle(
    aguiEvent.toolCallResult({
      toolCallId: 'surface',
      toolCallName: 'Render',
      x: { componentName: 'Surface', props: { surfaceId: 'accepted' } },
    }),
    'response-1',
  );
  assert.equal(store.current?.tools[0].surfaceId, 'accepted');
  tool(store, 'failed', 'Surface');
  store.handle(
    aguiEvent.toolCallResult({
      toolCallId: 'failed',
      toolCallName: 'Render',
      x: { componentName: 'Surface', props: { surfaceId: 'invalid' }, isError: true },
    }),
    'response-1',
  );
  assert.equal(store.current?.tools[1].surfaceId, undefined);
});
