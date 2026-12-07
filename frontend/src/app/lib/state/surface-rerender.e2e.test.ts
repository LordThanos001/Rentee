/**
 * End-to-end from the browser wire boundary: the client store applies the
 * create/update pair and the real walker and stage resolver determine what the
 * visitor would see. Server-side composition and text-only recovery have their
 * own tests; keeping this fixture at the wire boundary preserves the client and
 * server ownership boundary.
 *
 * Unit tests on either side passed while the pair was still capable of showing
 * a blank screen — this exercises them together, on the exact sequence a
 * re-render produces (`createSurface` then `updateComponents`, twice, same
 * `surfaceId`), which is the shape live logs show the model actually emitting.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { A2uiSurfaceStore } from './A2uiSurfaceStore.ts';
import { resolveSurface } from '../../../../vendor/agentplace-a2ui/walker.ts';
import { resolveStageView, type StageViewInput } from '../stage/stage-view.ts';
import { UiStateStore } from './UiStateStore.ts';

interface TestSection {
  component: string;
  props: Record<string, unknown>;
}

interface SurfaceEvent {
  name: string;
  value: unknown;
}

function sectionNodeId(section: TestSection, index: number): string {
  if (section.component === 'Signup') {
    return 'Signup-fields';
  }
  return `${section.component}-${index}`;
}

function surfaceEvents(sections: TestSection[]): SurfaceEvent[] {
  const ids = sections.map(sectionNodeId);
  return [
    {
      name: 'agentplace.a2ui.createSurface',
      value: {
        surfaceId: 'demo-dashboard',
        catalogId: 'agentplace:builtin-v1',
        fallbackMarkdown: '',
      },
    },
    {
      name: 'agentplace.a2ui.updateComponents',
      value: {
        surfaceId: 'demo-dashboard',
        components: [
          { id: 'root', component: 'Column', children: ids },
          ...sections.map((section, index) => ({
            ...section.props,
            id: ids[index],
            component: section.component,
          })),
        ],
      },
    },
  ];
}

function render(
  store: A2uiSurfaceStore,
  sections: Array<{ component: string; props: Record<string, unknown> }>,
  responseId: string,
) {
  // Applied one at a time, exactly as `AguiClientConsumer` dispatches them.
  for (const event of surfaceEvents(sections)) {
    store.applySurfaceEvent(event.name, event.value, responseId);
  }
}

function visibleComponents(store: A2uiSurfaceStore): string[] {
  const surface = store.surfaces.get('demo-dashboard');
  if (!surface) {
    return [];
  }
  const tree = resolveSurface(surface, {});
  return (tree?.children ?? []).map((child) => child.component);
}

function stageSurfaces(store: A2uiSurfaceStore): StageViewInput['surfaces'] {
  return [...store.surfaces.values()].map((surface) => ({
    id: surface.surfaceId,
    responseId: surface.responseId,
    lastTouchedResponseId: surface.lastTouchedResponseId,
    hasContent: surface.components.size > 0,
  }));
}

describe('e2e — re-rendering a surface', () => {
  it('applies a recovered update to the held active surface', () => {
    const store = new A2uiSurfaceStore();
    render(store, [{ component: 'TextBlock', props: { body: 'Treatment overview' } }], 'r0');
    const previousView = resolveStageView(
      {
        turns: [
          {
            id: 'turn-r0',
            request: 'Tell me about this treatment',
            responseId: 'r0',
            surfaceIds: [],
            responsePreview: '',
            responseText: '',
          },
        ],
        selectedIndex: null,
        surfaces: stageSurfaces(store),
        processPartKey: null,
        userRequestPending: false,
      },
      null,
    );
    assert.deepStrictEqual(previousView, {
      kind: 'surface',
      key: 'surface:demo-dashboard',
      surfaceId: 'demo-dashboard',
    });

    const turns = [
      {
        id: 'turn-r0',
        request: 'Tell me about this treatment',
        responseId: 'r0',
        surfaceIds: [],
        responsePreview: '',
        responseText: '',
      },
      {
        id: 'turn-r1',
        request: 'Is it painful?',
        responseId: 'r1',
        surfaceIds: [],
        responsePreview: 'Most people describe brief discomfort.',
        responseText: 'Most people describe brief discomfort.',
      },
    ];
    const heldView = resolveStageView(
      {
        turns,
        selectedIndex: null,
        surfaces: stageSurfaces(store),
        processPartKey: null,
        userRequestPending: true,
      },
      previousView,
    );
    assert.strictEqual(heldView, previousView);

    render(
      store,
      [
        {
          component: 'TextBlock',
          props: { body: 'Most people describe brief discomfort.' },
        },
      ],
      'r1',
    );
    assert.deepStrictEqual(
      resolveStageView(
        {
          turns,
          selectedIndex: null,
          surfaces: stageSurfaces(store),
          processPartKey: null,
          userRequestPending: false,
        },
        previousView,
      ),
      {
        kind: 'surface',
        key: 'surface:demo-dashboard',
        surfaceId: 'demo-dashboard',
      },
    );
    assert.deepStrictEqual(visibleComponents(store), ['TextBlock']);
    const recoveredSurface = store.surfaces.get('demo-dashboard');
    const recoveredText = [...(recoveredSurface?.components.values() ?? [])].find(
      (component) => component.component === 'TextBlock',
    );
    assert.strictEqual(recoveredSurface?.lastTouchedResponseId, 'r1');
    assert.strictEqual(recoveredText?.body, 'Most people describe brief discomfort.');
  });

  it('shows the SECOND render, not a blank screen', () => {
    const store = new A2uiSurfaceStore();
    render(store, [{ component: 'TextBlock', props: { body: 'First' } }], 'r1');
    assert.deepStrictEqual(visibleComponents(store), ['TextBlock']);

    render(
      store,
      [
        { component: 'TextBlock', props: { body: 'Second' } },
        { component: 'Signup', props: { fields: [{ id: 'email' }] } },
      ],
      'r2',
    );
    assert.deepStrictEqual(visibleComponents(store), ['TextBlock', 'Signup']);
  });

  it('never exposes an empty screen between the two events', () => {
    const store = new A2uiSurfaceStore();
    render(store, [{ component: 'TextBlock', props: { body: 'First' } }], 'r1');

    const events = surfaceEvents([{ component: 'TextBlock', props: { body: 'Second' } }]);
    // Apply ONLY the createSurface half — the state a render between the two
    // events would paint.
    const create = events[0];
    assert.ok(create);
    store.applySurfaceEvent(create.name, create.value, 'r2');
    assert.deepStrictEqual(
      visibleComponents(store),
      ['TextBlock'],
      'the previous tree must stay mounted until the replacement lands',
    );
  });

  it('drops the old composition rather than orphaning it', () => {
    const store = new A2uiSurfaceStore();
    render(
      store,
      [
        { component: 'TextBlock', props: { body: 'First' } },
        { component: 'Signup', props: { fields: [{ id: 'email' }] } },
      ],
      'r1',
    );
    render(store, [{ component: 'TextBlock', props: { body: 'Only prose now' } }], 'r2');

    assert.deepStrictEqual(visibleComponents(store), ['TextBlock']);
    assert.strictEqual(
      store.surfaces.get('demo-dashboard')?.components.size,
      2,
      'root + one section — the dropped Signup is gone, not orphaned',
    );
  });

  it('hides and restores a field using its saved binding independently of component identity', () => {
    const store = new A2uiSurfaceStore();
    const uiState = new UiStateStore();
    uiState.setLocal('/surfaces/demo-dashboard/form/email', 'visitor@example.com');
    for (const [index, component] of ['Signup', null, 'TextField'].entries()) {
      const sections = [{ component: 'TextBlock', props: { body: 'An answer' } }];
      render(
        store,
        component
          ? [...sections, { component, props: { value: { path: '/form/email' } } }]
          : sections,
        `r${index}`,
      );
      const surface = store.surfaces.get('demo-dashboard');
      assert.ok(surface);
      const resolved = resolveSurface(surface, uiState.get('/surfaces/demo-dashboard'));
      const field = resolved?.children.find((node) => node.component === component);
      if (component) {
        assert.strictEqual(field?.props.value, 'visitor@example.com');
        assert.strictEqual(field?.bindings.value, '/form/email');
      } else {
        assert.deepStrictEqual(visibleComponents(store), ['TextBlock']);
      }
      assert.strictEqual(uiState.get('/surfaces/demo-dashboard/form/email'), 'visitor@example.com');
    }
  });
});
