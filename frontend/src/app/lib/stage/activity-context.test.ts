import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  activitySurfaceNavigationTargets,
  activitySurfaceTurnIndex,
  resolveActivityContext,
  activityGroups,
  activityDisplayState,
} from './activity-context.ts';
import type { TurnEntry } from './turn-index.ts';
import type { RunActivity, ToolActivity } from './NarrationStore.ts';

test('session groups retain earlier observations when the current response or rail selection changes', () => {
  const earlier: RunActivity = {
    responseId: 'response-old',
    state: 'finished',
    tools: [],
    truncated: false,
  };
  const current: RunActivity = { ...earlier, responseId: 'response-new', state: 'running' };
  const runs = new Map([
    [earlier.responseId, earlier],
    [current.responseId, current],
  ]);
  for (const viewingHistory of [false, true]) {
    const groups = activityGroups(
      runs,
      baseline.turns,
      resolveActivityContext({ ...baseline, viewingHistory }),
    );
    assert.deepEqual(
      groups.map((group) => group.responseId),
      ['response-old', 'response-new'],
    );
    assert.deepEqual(
      groups.map((group) => group.request),
      ['Earlier question', 'New question'],
    );
    assert.strictEqual(groups[0].run, earlier);
    assert.strictEqual(groups[1].run, current);
  }
  const pending = activityGroups(
    runs,
    baseline.turns,
    resolveActivityContext({ ...baseline, pendingRequest: 'Waiting for admission' }),
  );
  assert.equal(pending.length, 2);
  assert.equal(pending[1].request, 'New question');
});

test('unavailable restored selection is explicit without synthesizing or hiding observed runs', () => {
  const current: RunActivity = {
    responseId: 'response-new',
    state: 'finished',
    tools: [],
    truncated: false,
  };
  const groups = activityGroups(
    new Map([[current.responseId, current]]),
    baseline.turns,
    resolveActivityContext({ ...baseline, viewingHistory: true }),
  );
  assert.equal(groups.length, 2);
  assert.equal(groups[0].responseId, 'response-old');
  assert.equal(groups[0].run, undefined);
  assert.strictEqual(groups[1].run, current);
});

test('groups hide arrival instructions, deduplicate shared responses, and do not call unknown requests Home', () => {
  const run: RunActivity = {
    responseId: 'response-old',
    state: 'finished',
    tools: [],
    truncated: false,
  };
  const runs = new Map([[run.responseId, run]]);
  const [home] = activityGroups(runs, [{ ...old, home: true, request: '[hidden]' }], {
    sharedResponse: false,
  });
  assert.equal(home.home, true);
  assert.equal(home.request, undefined);
  const shared = activityGroups(runs, [old, { ...live, responseId: old.responseId }], {
    sharedResponse: false,
  });
  assert.equal(shared.length, 1);
  assert.equal(shared[0].sharedResponse, true);
  const [unknown] = activityGroups(runs, [], { responseId: run.responseId, sharedResponse: false });
  assert.equal(unknown.home, false);
});

test('render completion requires accepted client application, without masking failure', () => {
  const tool: ToolActivity = { toolCallId: 'render', kind: 'surface', state: 'returned' };
  assert.equal(activityDisplayState(tool), 'unconfirmed');
  assert.equal(activityDisplayState({ ...tool, surfaceApplied: true }), 'returned');
  assert.equal(activityDisplayState({ ...tool, surfaceApplied: true, state: 'failed' }), 'failed');
  assert.equal(activityDisplayState({ ...tool, kind: 'service' }), 'returned');
});

const old: TurnEntry = {
  id: 'opening-old',
  responseId: 'response-old',
  request: 'Earlier question',
  surfaceIds: ['retained'],
  responseText: '',
  responsePreview: '',
};
const live: TurnEntry = {
  ...old,
  id: 'opening-new',
  responseId: 'response-new',
  request: 'New question',
};
const baseline = {
  turns: [old, live],
  selectedTurn: old,
  viewingHistory: false,
  currentResponseId: live.responseId ?? null,
  pendingRequest: null,
};

test('rail detour keeps earlier request and facts associated while another response runs', () => {
  assert.deepEqual(resolveActivityContext({ ...baseline, viewingHistory: true }), {
    responseId: 'response-old',
    request: 'Earlier question',
    sharedResponse: false,
  });
  assert.deepEqual(resolveActivityContext(baseline), {
    responseId: 'response-new',
    request: 'New question',
    sharedResponse: false,
  });
});
test('pending admission does not relabel an earlier response with the new request', () => {
  assert.deepEqual(resolveActivityContext({ ...baseline, pendingRequest: 'Not admitted yet' }), {
    request: 'Not admitted yet',
    sharedResponse: false,
  });
});
test('shared response uses selected request, without claiming per-surface activity', () => {
  assert.deepEqual(
    resolveActivityContext({
      ...baseline,
      viewingHistory: true,
      turns: [old, { ...live, responseId: old.responseId }],
    }),
    { responseId: 'response-old', request: 'Earlier question', sharedResponse: true },
  );
});
test('restored content still selects its response when no activity was retained', () => {
  assert.deepEqual(resolveActivityContext({ ...baseline, currentResponseId: null }), {
    responseId: 'response-old',
    request: 'Earlier question',
    sharedResponse: false,
  });
});
test('automatic arrival never exposes its synthetic request', () => {
  assert.deepEqual(
    resolveActivityContext({
      ...baseline,
      currentResponseId: null,
      selectedTurn: { ...old, home: true, request: '[hidden instruction]' },
    }),
    { responseId: 'response-old', request: undefined, sharedResponse: false },
  );
});

test('activity links resolve only the exact artifact the rail can display', () => {
  const turns = [{ ...old, surfaceIds: ['intermediate', 'final'] }, live];
  assert.equal(activitySurfaceTurnIndex(turns, 'intermediate'), -1);
  assert.equal(activitySurfaceTurnIndex(turns, 'final'), 0);
  assert.equal(activitySurfaceTurnIndex(turns, 'retained'), 1);
  assert.equal(activitySurfaceTurnIndex(turns, 'missing'), -1);
});

test('answer navigation excludes the visible, missing and intermediate artifacts', () => {
  const turns = [{ ...old, surfaceIds: ['intermediate', 'final'] }, live];
  const retained = ['intermediate', 'final', 'retained', 'orphaned'];
  assert.deepEqual(activitySurfaceNavigationTargets(turns, retained, 'retained'), ['final']);
  assert.deepEqual(activitySurfaceNavigationTargets(turns, retained, 'final'), ['retained']);
  assert.deepEqual(activitySurfaceNavigationTargets(turns, ['retained'], null), ['retained']);
});
