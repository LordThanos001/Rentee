import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createIntl } from 'react-intl';
import { resolveDockNarration, type DockNarrationState } from './dock-narration.ts';

const intl = createIntl({ locale: 'en', messages: {} });
const idle: DockNarrationState = {
  voiceActive: false,
  voiceState: 'idle',
  voiceCaption: '',
  voiceRunBusy: false,
  runInFlight: false,
  narration: '',
};

test('voice shows task progress before voice admission arrives', () => {
  assert.deepEqual(resolveDockNarration({ ...idle, voiceActive: true, runInFlight: true }, intl), {
    text: 'Working…',
    variant: 'status',
  });
});

test('transcription takes precedence while a delegated run is working', () => {
  assert.deepEqual(
    resolveDockNarration(
      {
        ...idle,
        voiceActive: true,
        voiceState: 'speaking',
        voiceRunBusy: true,
        voiceCaption: 'Here are your options.',
        narration: 'Preparing your comparison…',
      },
      intl,
    ),
    { text: 'Here are your options.', variant: 'caption' },
  );
});

test('voice admission without narration still has a working line', () => {
  assert.deepEqual(resolveDockNarration({ ...idle, voiceActive: true, voiceRunBusy: true }, intl), {
    text: 'Working…',
    variant: 'status',
  });
});

test('caption priority does not depend on independently arriving audio activity', () => {
  assert.deepEqual(
    resolveDockNarration(
      {
        ...idle,
        voiceActive: true,
        voiceState: 'listening',
        voiceCaption: 'I will prepare that.',
        voiceRunBusy: true,
        narration: 'Preparing your comparison…',
      },
      intl,
    ),
    { text: 'I will prepare that.', variant: 'caption' },
  );
});

test('caption clearing restores task progress and terminal activity clears it', () => {
  const state = { ...idle, voiceActive: true, voiceRunBusy: true, narration: 'Checking options…' };
  assert.deepEqual(resolveDockNarration(state, intl), {
    text: 'Checking options…',
    variant: 'status',
  });
  assert.deepEqual(resolveDockNarration({ ...state, voiceRunBusy: false }, intl), {
    text: '',
    variant: 'status',
  });
});

test('text mode shows task status and ignores voice captions', () => {
  assert.deepEqual(
    resolveDockNarration(
      { ...idle, runInFlight: true, voiceCaption: 'Old speech', narration: 'Searching…' },
      intl,
    ),
    { text: 'Searching…', variant: 'status' },
  );
  assert.deepEqual(resolveDockNarration({ ...idle, narration: 'Old progress' }, intl), {
    text: '',
    variant: 'status',
  });
});

test('connection status uses the active locale', () => {
  const localized = createIntl({ locale: 'ru', messages: { 'voice.connecting': 'Соединение…' } });
  const line = resolveDockNarration(
    { ...idle, voiceActive: true, voiceState: 'connecting' },
    localized,
  );
  assert.equal(line.variant, 'status');
  assert.equal(line.text, 'Соединение…');
});
