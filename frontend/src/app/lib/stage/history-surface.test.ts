import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ContentType,
  type AgentContent,
  type ComponentContent,
} from '../../../lib/agent-library.ts';
import { buildTurnIndex } from './turn-index.ts';
import {
  presentationTargetForStage,
  resolveStageView,
  type StageViewInput,
  voiceScreenSelectionForStage,
} from './stage-view.ts';
import { A2uiSurfaceStore } from '../state/A2uiSurfaceStore.ts';
import { UiStateStore } from '../state/UiStateStore.ts';
import { resolveSurface } from '../../../../vendor/agentplace-a2ui/walker.ts';
import { surfaceRendersSomething } from './surface-content.ts';

function output(index: number, title: string): ComponentContent {
  return {
    type: ContentType.Component,
    messageId: `output-${index}`,
    responseId: `response-${index}`,
    componentName: 'Surface',
    props: {
      surfaceId: 'vio-home',
      component: 'Card',
      surfaceReplay: [
        {
          name: 'agentplace.a2ui.createSurface',
          value: { surfaceId: 'vio-home', catalogId: 'test' },
        },
        {
          name: 'agentplace.a2ui.updateComponents',
          value: {
            surfaceId: 'vio-home',
            components: [{ id: 'root', component: 'Card', title, value: { path: '/name' } }],
          },
        },
      ],
    },
    fallbackText: title,
    streaming: { toolName: 'RenderCard', toolCallId: `call-${index}`, state: 'output-available' },
  };
}

const titles = [
  'Your goals. Your care. Your VIO.',
  'Explore our treatments',
  'Skin treatments',
  'Our VIO treatment categories',
];

function conversation(): AgentContent[] {
  return titles.flatMap((title, index) => [
    {
      type: ContentType.Text,
      role: 'user',
      messageId: `request-${index}`,
      responseId: `response-${index}`,
      content: title,
      hidden: index === 0,
    },
    output(index, title),
  ]);
}

test('each rail entry renders its own composition after same-surface updates and reload', () => {
  for (const contents of [conversation(), JSON.parse(JSON.stringify(conversation()))]) {
    const turns = buildTurnIndex(contents);
    const live = new A2uiSurfaceStore();
    live.applySurfaceEvents(
      [
        {
          name: 'agentplace.a2ui.createSurface',
          value: { surfaceId: 'vio-home', catalogId: 'test' },
        },
        {
          name: 'agentplace.a2ui.updateComponents',
          value: {
            surfaceId: 'vio-home',
            components: [
              { id: 'root', component: 'Card', title: titles[3], value: { path: '/name' } },
            ],
          },
        },
      ],
      'response-3',
    );
    const values = new UiStateStore();
    values.setLocal('/surfaces/vio-home/name', 'Current visitor name');
    const originalMap = live.surfaces;

    for (const selectedIndex of [0, 2, 1, 3]) {
      const view = resolveStageView(
        {
          turns,
          selectedIndex,
          surfaces: [{ id: 'vio-home', responseId: 'response-3' }],
          processPartKey: null,
          userRequestPending: false,
        },
        null,
      );
      assert.equal(view.kind, 'surface');
      if (view.kind !== 'surface') {
        throw new Error('Expected a surface');
      }
      const surface = view.snapshot ?? live.surfaces.get(view.surfaceId);
      assert.ok(surface);
      assert.equal(resolveSurface(surface, {})?.props.title, titles[selectedIndex]);
      assert.equal(
        resolveSurface(surface, { name: values.get('/surfaces/vio-home/name') })?.props.value,
        'Current visitor name',
        'historical result props stay historical while editable bindings use current values',
      );
      assert.equal(live.surfaces, originalMap, 'history cannot replace the live surface');
      assert.equal(values.get('/surfaces/vio-home/name'), 'Current visitor name');
      if (selectedIndex !== 3) {
        assert.equal(view.key, `content:output-${selectedIndex}`);
        assert.deepEqual(presentationTargetForStage(view), {
          surfaceId: 'vio-home',
          contentId: `output-${selectedIndex}`,
        });
        assert.deepEqual(
          voiceScreenSelectionForStage({
            view,
            turns,
            processNarration: '',
            copy: { transcriptOpen: '', workInProgress: '', screenTextTruncated: '' },
          }),
          { kind: 'surface', surfaceId: 'vio-home', contentId: `output-${selectedIndex}` },
        );
      } else {
        assert.equal(view.contentId, undefined, 'live head continues following updates');
      }
    }
  }
});

test('a historical follow-up holds its origin through admission, echo and failure until new content', () => {
  const turns = buildTurnIndex(conversation());
  const surfaces = [{ id: 'vio-home', responseId: 'response-3' }];
  const base = { turns, surfaces, processPartKey: null, userRequestPending: false };
  const origin = resolveStageView({ ...base, selectedIndex: 1 }, null);
  const following = {
    ...base,
    selectedIndex: null,
    followAfterTurnId: turns.at(-1)?.id,
    userRequestPending: true,
  };
  const assertOriginHeld = (input: StageViewInput, reason: string) => {
    const view = resolveStageView(input, origin);
    assert.equal(view, origin, reason);
    assert.deepEqual(presentationTargetForStage(view), {
      surfaceId: 'vio-home',
      contentId: 'output-1',
    });
  };
  assertOriginHeld(following, 'hold before the server echo');
  assertOriginHeld(
    { ...following, userRequestPending: false },
    'failed admission does not substitute an unrelated latest composition',
  );

  const echoed = {
    type: ContentType.Text,
    role: 'user' as const,
    messageId: 'new-request',
    responseId: 'new-response',
    content: 'Explain the old answer',
  };
  const afterEcho = { ...following, turns: buildTurnIndex([...conversation(), echoed]) };
  assertOriginHeld(afterEcho, 'hold after the server echo');
  assertOriginHeld(
    { ...afterEcho, userRequestPending: false },
    'failed or cancelled runs without output retain the origin',
  );
  const replacement = resolveStageView(
    { ...afterEcho, surfaces: [{ id: 'vio-home', responseId: 'new-response' }] },
    origin,
  );
  assert.deepEqual(replacement, {
    kind: 'surface',
    key: 'surface:vio-home',
    surfaceId: 'vio-home',
  });

  const manualHistory = resolveStageView({ ...afterEcho, selectedIndex: 0 }, origin);
  assert.equal(manualHistory.kind === 'surface' && manualHistory.contentId, 'output-0');
  const returned = resolveStageView({ ...following, followAfterTurnId: undefined }, origin);
  assert.equal(
    returned.key,
    'surface:vio-home',
    'explicit return to latest clears the held submission origin',
  );
});

for (const surfaceId of ['vio-home', 'new-answer']) {
  test(`a historical follow-up waits for streamed content on ${surfaceId}`, () => {
    const live = new A2uiSurfaceStore();
    live.applySurfaceEvent(
      'agentplace.a2ui.createSurface',
      {
        surfaceId: 'vio-home',
        catalogId: 'test',
      },
      'response-3',
    );
    live.applySurfaceEvent(
      'agentplace.a2ui.updateComponents',
      {
        surfaceId: 'vio-home',
        toolCallId: 'accepted-call',
        components: [{ id: 'root', component: 'Card', title: titles[3] }],
      },
      'response-3',
    );
    const surfaces = () =>
      [...live.surfaces].map(([id, surface]) => ({
        id,
        responseId: surface.responseId,
        lastTouchedResponseId: surface.lastTouchedResponseId,
        awaitingReplacement: surface.awaitingReplacement,
        hasContent: surfaceRendersSomething(surface),
      }));
    const turns = buildTurnIndex(conversation());
    const origin = resolveStageView(
      {
        turns,
        selectedIndex: 1,
        surfaces: surfaces(),
        processPartKey: null,
        userRequestPending: false,
      },
      null,
    );
    const following = {
      turns: buildTurnIndex([
        ...conversation(),
        {
          type: ContentType.Text,
          role: 'user',
          messageId: 'new-request',
          responseId: 'new-response',
          content: 'Explain this answer',
        },
      ]),
      selectedIndex: null,
      followAfterTurnId: turns.at(-1)?.id,
      processPartKey: null,
      userRequestPending: true,
    };
    const resolve = () => resolveStageView({ ...following, surfaces: surfaces() }, origin);
    assert.equal(resolve(), origin, 'request echo alone cannot navigate');

    const createPreview = () =>
      live.applySurfaceEvent(
        'agentplace.a2ui.createSurface',
        {
          surfaceId,
          catalogId: 'test',
          previewToolCallId: 'new-call',
          ...(surfaceId === 'vio-home' ? { replacesToolCallId: 'accepted-call' } : {}),
        },
        'new-response',
      );
    createPreview();
    assert.equal(resolve(), origin, 'creation can retain old nodes but has no new content');
    live.applySurfaceEvent('agentplace.a2ui.deleteSurface', {
      surfaceId,
      previewToolCallId: 'new-call',
    });
    assert.equal(resolve(), origin, 'discarding an empty preview retains the selected answer');

    createPreview();
    live.applySurfaceEvent(
      'agentplace.a2ui.updateComponents',
      {
        surfaceId,
        previewToolCallId: 'new-call',
        components: [{ id: 'root', component: 'Column', children: [] }],
      },
      'new-response',
    );
    assert.equal(resolve(), origin, 'an empty streaming container cannot navigate');
    live.applySurfaceEvent(
      'agentplace.a2ui.updateComponents',
      {
        surfaceId,
        previewToolCallId: 'new-call',
        components: [
          { id: 'root', component: 'Column', children: ['answer'] },
          { id: 'answer', component: 'Card', title: 'The first useful part of your new answer' },
        ],
      },
      'new-response',
    );
    const firstContent = resolve();
    assert.deepEqual(firstContent, { kind: 'surface', key: `surface:${surfaceId}`, surfaceId });
    assert.equal(following.userRequestPending, true, 'navigation happens before completion');
    live.applySurfaceEvent(
      'agentplace.a2ui.updateComponents',
      {
        surfaceId,
        previewToolCallId: 'new-call',
        components: [{ id: 'answer', component: 'Card', title: 'More streamed content' }],
      },
      'new-response',
    );
    assert.deepEqual(
      resolveStageView({ ...following, surfaces: surfaces() }, firstContent),
      firstContent,
      'later partials keep the live component identity',
    );
  });
}

test('an unanswered historical turn carries only the composition preceding it', () => {
  const contents = conversation();
  contents.splice(4, 0, {
    type: ContentType.Text,
    role: 'user',
    messageId: 'voice-request',
    responseId: 'voice-response',
    content: 'Thanks',
    channel: 'voice',
  });
  const view = resolveStageView(
    {
      turns: buildTurnIndex(contents),
      selectedIndex: 2,
      surfaces: [],
      processPartKey: null,
      userRequestPending: false,
    },
    null,
  );
  assert.equal(view.kind, 'surface');
  if (view.kind === 'surface') {
    assert.equal(view.contentId, 'output-1');
  }
});

test('an unavailable historical composition uses its own readable fallback, never latest content', () => {
  const contents = conversation();
  const first = contents[1];
  if (first.type !== ContentType.Component) {
    throw new Error('Expected surface');
  }
  first.props.surfaceReplay = [{ name: 'invalid', value: {} }];
  const view = resolveStageView(
    {
      turns: buildTurnIndex(contents),
      selectedIndex: 0,
      surfaces: [{ id: 'vio-home', responseId: 'response-0' }],
      processPartKey: null,
      userRequestPending: false,
    },
    null,
  );
  assert.deepEqual(view, { kind: 'text', key: 'text:0', turnIndex: 0 });
});

test('history remains pinned while live work updates the same artifact', () => {
  const turns = buildTurnIndex(conversation());
  const input = {
    turns,
    selectedIndex: 1,
    surfaces: [{ id: 'vio-home', responseId: 'new-response' }],
    processPartKey: null,
    userRequestPending: true,
  };
  const view = resolveStageView(input, null);
  assert.equal(view.kind, 'surface');
  if (view.kind === 'surface') {
    assert.equal(view.snapshot?.components.get('root')?.title, titles[1]);
  }
});

test('missing replay and fallback produce an unavailable view rather than an endless loader', () => {
  const contents = conversation();
  const first = contents[1];
  if (first.type !== ContentType.Component) {
    throw new Error('Expected surface');
  }
  delete first.props.surfaceReplay;
  delete first.fallbackText;
  const view = resolveStageView(
    {
      turns: buildTurnIndex(contents),
      selectedIndex: 0,
      surfaces: [],
      processPartKey: null,
      userRequestPending: false,
    },
    null,
  );
  assert.deepEqual(view, { kind: 'unavailable', key: 'unavailable:output-0' });
});
