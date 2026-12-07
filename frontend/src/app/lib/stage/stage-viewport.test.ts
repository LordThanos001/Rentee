import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  IDLE_VIEWPORT_LIFT,
  KEYBOARD_HEIGHT_DEFICIT_PX,
  resolveViewportLift,
  viewportLiftVariables,
} from './stage-viewport.ts';

const base = {
  windowInnerHeight: 844,
  visualViewportHeight: 844,
  visualViewportOffsetTop: 0,
  visualViewportScale: 1,
};

test('no deficit and ordinary toolbar resizes do not lift controls', () => {
  for (const deficit of [0, 44, 85, KEYBOARD_HEIGHT_DEFICIT_PX - 1]) {
    const state = resolveViewportLift({ ...base, visualViewportHeight: 844 - deficit });
    assert.deepEqual(state, IDLE_VIEWPORT_LIFT);
    assert.deepEqual(viewportLiftVariables(state), {});
  }
});

test('retains the original keyboard threshold for desktop compact mode', () => {
  const result = resolveViewportLift({ ...base, visualViewportHeight: 724 });
  assert.deepEqual(result, { height: 724, offset: 0, bottomInset: 120, compact: true });
});

test('keyboard lift is the occluded bottom area, not the whole height deficit after panning', () => {
  for (const offset of [0, 48, 200, 320]) {
    const result = resolveViewportLift({
      ...base,
      visualViewportHeight: 524,
      visualViewportOffsetTop: offset,
    });
    assert.equal(result.bottomInset, 320 - offset);
    // The bottom of fixed controls equals the bottom of the visual viewport.
    assert.equal(base.windowInnerHeight - result.bottomInset, result.height + result.offset);
  }
});

test('pinch zoom does not override native panning even with a keyboard-sized deficit', () => {
  for (const scale of [0.8, 1.5, 2]) {
    assert.deepEqual(
      resolveViewportLift({ ...base, visualViewportHeight: 400, visualViewportScale: scale }),
      IDLE_VIEWPORT_LIFT,
    );
  }
});

test('transient viewport offsets cannot place controls below the layout viewport', () => {
  for (const offset of [-12, 0, 48, 320, 500]) {
    const result = resolveViewportLift({
      ...base,
      visualViewportHeight: 524,
      visualViewportOffsetTop: offset,
    });
    assert.ok(result.offset >= 0 && result.offset <= 320);
    assert.ok(result.bottomInset >= 0 && result.bottomInset <= 320);
  }
});

test('closing the keyboard clears all offsets and does not set document height/transform', () => {
  const open = viewportLiftVariables(
    resolveViewportLift({ ...base, visualViewportHeight: 524, visualViewportOffsetTop: 48 }),
  );
  assert.deepEqual(open, {
    '--stage-viewport-height': '524px',
    '--stage-viewport-transform': 'translateY(48px)',
    '--stage-keyboard-inset': '272px',
    '--stage-visual-top': '48px',
  });
  assert.equal('height' in open, false);
  assert.equal('transform' in open, false);
  assert.deepEqual(viewportLiftVariables(resolveViewportLift(base)), {});
});

test('phone landscape keyboard geometry keeps controls in the visual viewport', () => {
  const result = resolveViewportLift({
    windowInnerHeight: 390,
    visualViewportHeight: 180,
    visualViewportOffsetTop: 32,
    visualViewportScale: 1,
  });
  assert.equal(result.bottomInset, 178);
  assert.equal(390 - result.bottomInset, 212);
});

test('inactive and invalid viewport samples do not collapse the page', () => {
  for (const height of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(
      resolveViewportLift({ ...base, visualViewportHeight: height }),
      IDLE_VIEWPORT_LIFT,
    );
  }
});
