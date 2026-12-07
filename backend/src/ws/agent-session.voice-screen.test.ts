import assert from 'node:assert';
import { describe, it } from 'node:test';
import { createComponent } from '../bl/agent/agent-library.ts';
import { AgentSession } from './agent-session.ts';
import { hydrateSession } from './session-hydration.ts';
import { resolvePresentationTarget } from './presentation-target.ts';

function makeSession(): AgentSession {
  return new AgentSession({
    sessionKey: 'voice-screen',
    userId: 'user-1',
    configId: 'agent-1',
    ttlMs: 60_000,
  });
}

function storedSurface(messageId: string, title: string) {
  return createComponent({
    messageId,
    componentName: 'Surface',
    props: {
      surfaceId: 'surface-1',
      component: 'Card',
      surfaceReplay: [
        {
          name: 'agentplace.a2ui.createSurface',
          value: { surfaceId: 'surface-1', catalogId: 'test' },
        },
        {
          name: 'agentplace.a2ui.updateComponents',
          value: { surfaceId: 'surface-1', components: [{ id: 'root', component: 'Card', title }] },
        },
      ],
    },
  });
}

describe('historical composition retention', () => {
  it('uses imported content and forgets the replaced history', async () => {
    const session = makeSession();
    session.pushContent(storedSurface('old', 'Old'));
    await session.importState([{ content: storedSurface('imported', 'Imported') }]);
    assert.equal(session.activeSurfaceContext('surface-1', 'old'), null);
    assert.equal(session.screenForVoice('surface-1', 'old'), null);
    assert.deepEqual(session.activeSurfaceContext('surface-1', 'imported')?.sections, [
      { component: 'Card', props: { title: 'Imported' } },
    ]);
    assert.deepEqual(session.screenForVoice('surface-1', 'imported')?.sections, [
      { component: 'Card', props: { title: 'Imported' } },
    ]);
    await session.importState([]);
    assert.equal(session.activeSurfaceContext('surface-1', 'imported'), null);
    session.cleanup();
  });

  it('does not retain evicted content in a separate index', async () => {
    const session = makeSession();
    session.pushContent(storedSurface('old', 'Old'));
    for (let index = 0; index < 500; index++) {
      session.pushContent(
        createComponent({ messageId: `other-${index}`, componentName: 'Other', props: {} }),
      );
    }
    assert.equal(session.activeSurfaceContext('surface-1', 'old'), null);
    session.pushContent(storedSurface('new', 'New'));
    assert.equal(session.activeSurfaceContext('surface-1', 'new')?.contentId, 'new');
    assert.equal((await session.getStoredContents()).length, 500);
    session.cleanup();
    assert.equal(session.activeSurfaceContext('surface-1', 'new'), null);
  });

  it('does not admit failed or hidden imported outputs as historical context', async () => {
    const session = makeSession();
    const hidden = storedSurface('hidden', 'Hidden');
    hidden.hidden = true;
    const failed = storedSurface('failed', 'Failed');
    failed.streaming = { toolName: 'RenderCard', toolCallId: 'failed-call', state: 'output-error' };
    await session.importState([{ content: hidden }, { content: failed }]);
    assert.equal(session.activeSurfaceContext('surface-1', 'hidden'), null);
    assert.equal(session.activeSurfaceContext('surface-1', 'failed'), null);
    session.cleanup();
  });
});

function renderSurface(session: AgentSession, surfaceId: string, title: string): void {
  session.recordA2uiEvent({
    type: 'CUSTOM',
    name: 'agentplace.a2ui.createSurface',
    value: { surfaceId, catalogId: 'catalog-1' },
  });
  session.recordA2uiEvent({
    type: 'CUSTOM',
    name: 'agentplace.a2ui.updateComponents',
    value: {
      surfaceId,
      components: [
        { id: 'root', component: 'Column', children: [`Card-${surfaceId}`] },
        { id: `Card-${surfaceId}`, component: 'Card', title },
      ],
    },
  });
}

describe('AgentSession.screenForVoice', () => {
  it('cleans an interrupted preview without losing the retained screen', () => {
    const session = makeSession();
    renderSurface(session, 'accepted', 'Retained answer');
    session.recordA2uiEvent(
      {
        type: 'CUSTOM',
        name: 'agentplace.a2ui.createSurface',
        value: { surfaceId: 'preview', catalogId: 'catalog-1', previewToolCallId: 'call' },
      },
      'response',
    );
    for (const event of session.pendingSurfaceCleanup('response')) {
      session.recordA2uiEvent({ type: 'CUSTOM', ...event }, 'response');
    }
    assert.equal(session.screenForVoice('preview'), null);
    assert.deepStrictEqual(session.screenForVoice('accepted')?.sections, [
      { component: 'Card', props: { title: 'Retained answer' } },
    ]);
  });
  it('resolves the browser-selected surface to its current state, and only rendered surfaces', () => {
    const session = makeSession();
    renderSurface(session, 'surface-1', 'First');
    renderSurface(session, 'surface-2', 'Second');

    assert.deepStrictEqual(session.screenForVoice('surface-1')?.sections, [
      { component: 'Card', props: { title: 'First' } },
    ]);
    assert.deepStrictEqual(session.screenForVoice('surface-2')?.sections, [
      { component: 'Card', props: { title: 'Second' } },
    ]);
    assert.strictEqual(session.screenForVoice('unknown'), null);
  });

  it('resolves a default single-root render — the shape RenderTable and RenderChart emit', () => {
    const session = makeSession();
    session.recordA2uiEvent({
      type: 'CUSTOM',
      name: 'agentplace.a2ui.createSurface',
      value: { surfaceId: 'demo-test-table', catalogId: 'catalog-1' },
    });
    // buildSurfaceEvents without a compose hook emits exactly one node:
    // the component itself as the root, no children array.
    session.recordA2uiEvent({
      type: 'CUSTOM',
      name: 'agentplace.a2ui.updateComponents',
      value: {
        surfaceId: 'demo-test-table',
        components: [{ id: 'root', component: 'Table', title: 'Demo Table' }],
      },
    });

    assert.deepStrictEqual(session.screenForVoice('demo-test-table')?.sections, [
      { component: 'Table', props: { title: 'Demo Table' } },
    ]);
  });

  it('resolves a re-rendered surface to what the visitor sees now', () => {
    const session = makeSession();
    renderSurface(session, 'surface-1', 'First');
    renderSurface(session, 'surface-1', 'Updated');

    assert.deepStrictEqual(session.screenForVoice('surface-1')?.sections, [
      { component: 'Card', props: { title: 'Updated' } },
    ]);
  });
});

describe('AgentSession.activeSurfaceContext', () => {
  it('resolves historical composition for typed and voice follow-ups without changing the live surface, including hydration', async () => {
    const content = createComponent({
      messageId: 'accepted-home',
      responseId: 'home-run',
      componentName: 'Surface',
      props: {
        surfaceId: 'surface-1',
        component: 'Card',
        surfaceReplay: [
          {
            name: 'agentplace.a2ui.createSurface',
            value: { surfaceId: 'surface-1', catalogId: 'catalog-1' },
          },
          {
            name: 'agentplace.a2ui.updateComponents',
            value: {
              surfaceId: 'surface-1',
              components: [{ id: 'root', component: 'Card', title: 'Home' }],
            },
          },
        ],
      },
    });
    const latest = createComponent({
      messageId: 'accepted-categories',
      componentName: 'Surface',
      props: {
        surfaceId: 'surface-1',
        component: 'Card',
        surfaceReplay: [
          {
            name: 'agentplace.a2ui.createSurface',
            value: { surfaceId: 'surface-1', catalogId: 'catalog-1' },
          },
          {
            name: 'agentplace.a2ui.updateComponents',
            value: {
              surfaceId: 'surface-1',
              components: [{ id: 'root', component: 'Card', title: 'Categories' }],
            },
          },
        ],
      },
    });
    for (const restored of [false, true]) {
      const session = makeSession();
      if (restored) {
        await hydrateSession(session, { loadContent: async () => [content, latest] });
      } else {
        session.pushContent(content);
        session.pushContent(latest);
        renderSurface(session, 'surface-1', 'Categories');
      }
      const target = resolvePresentationTarget(
        { surfaceId: 'surface-1', contentId: 'accepted-home' },
        (id, contentId) => session.activeSurfaceContext(id, contentId),
      );
      assert.strictEqual(target.status, 'accepted');
      assert.deepStrictEqual(target.activeSurface?.sections, [
        { component: 'Card', props: { title: 'Home' } },
      ]);
      assert.strictEqual(target.activeSurface?.contentId, 'accepted-home');
      assert.deepStrictEqual(session.screenForVoice('surface-1', 'accepted-home')?.sections, [
        { component: 'Card', props: { title: 'Home' } },
      ]);
      assert.strictEqual(session.screenForVoice('surface-1', 'accepted-home')?.runId, 'home-run');
      renderSurface(session, 'surface-1', 'Updated again');
      assert.deepStrictEqual(
        target.activeSurface?.sections,
        [{ component: 'Card', props: { title: 'Home' } }],
        'admitted context stays fixed while queued',
      );
      assert.deepStrictEqual(session.activeSurfaceContext('surface-1')?.sections, [
        { component: 'Card', props: { title: 'Updated again' } },
      ]);
      assert.strictEqual(
        session.activeSurfaceContext('surface-1', 'another-session-content'),
        null,
      );
      assert.strictEqual(session.screenForVoice('another-surface', 'accepted-home'), null);
    }
  });
  it('combines current visible structure with the last successful render contract', () => {
    const session = makeSession();
    renderSurface(session, 'surface-1', 'Comfort and pain');
    session.pushContent(
      createComponent({
        messageId: 'call-1',
        componentName: 'Surface',
        props: { surfaceId: 'surface-1', component: 'RenderTreatment' },
        streaming: {
          toolName: 'RenderTreatment',
          toolCallId: 'call-1',
          state: 'output-available',
        },
      }),
    );

    assert.deepStrictEqual(session.activeSurfaceContext('surface-1'), {
      surfaceId: 'surface-1',
      renderContract: 'RenderTreatment',
      sections: [{ component: 'Card', props: { title: 'Comfort and pain' } }],
      nodes: [
        { id: 'root', component: 'Column', children: ['Card-surface-1'] },
        { id: 'Card-surface-1', component: 'Card', title: 'Comfort and pain' },
      ],
    });
    assert.strictEqual(session.activeSurfaceContext('unknown'), null);
  });

  it('does not index failed or unfinished Surface content', () => {
    const session = makeSession();
    renderSurface(session, 'surface-1', 'Overview');
    session.pushContent(
      createComponent({
        messageId: 'call-1',
        componentName: 'Surface',
        props: { surfaceId: 'surface-1', component: 'RenderBroken' },
        streaming: {
          toolName: 'RenderBroken',
          toolCallId: 'call-1',
          state: 'output-error',
        },
      }),
    );

    assert.strictEqual(session.activeSurfaceContext('surface-1')?.renderContract, null);
  });

  it('returns an immutable accepted-turn snapshot when the living surface later changes', () => {
    const session = makeSession();
    renderSurface(session, 'surface-1', 'Overview');

    const accepted = session.activeSurfaceContext('surface-1');
    renderSurface(session, 'surface-1', 'Recovery');

    assert.deepStrictEqual(accepted?.sections, [
      { component: 'Card', props: { title: 'Overview' } },
    ]);
    assert.deepStrictEqual(session.activeSurfaceContext('surface-1')?.sections, [
      { component: 'Card', props: { title: 'Recovery' } },
    ]);
  });
});
