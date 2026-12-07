import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readWaveformTheme } from './waveform-theme.ts';

function theme(tokens: Record<string, string>) {
  return readWaveformTheme({ getPropertyValue: (name) => tokens[name] ?? '' });
}

test('brand accent cannot collapse the default visitor and assistant colors', () => {
  const palette = theme({ '--primary': '120 100% 25%' });
  assert.deepEqual(palette.listening, { r: 181, g: 229, b: 127 });
  assert.deepEqual(palette.speaking, { r: 56, g: 98, b: 204 });
});

test('waveform can give listening and speaking different branded colors', () => {
  const palette = theme({
    '--primary': '0 100% 50%',
    '--voice-wave-listening': '120 100% 25%',
    '--voice-wave-speaking': '60 100% 50%',
    '--voice-wave-frequency': '0.012',
    '--voice-wave-speed': '0.7',
    '--voice-wave-width': '3',
  });
  assert.deepEqual(palette.listening, { r: 0, g: 128, b: 0 });
  assert.deepEqual(palette.speaking, { r: 255, g: 255, b: 0 });
  assert.equal(palette.frequency, 0.012);
  assert.equal(palette.speed, 0.7);
  assert.equal(palette.width, 3);
});

test('missing and invalid motion settings retain a visible, bounded waveform', () => {
  const defaults = theme({});
  assert.equal(defaults.frequency, 0.02);
  assert.equal(defaults.speed, 1);
  assert.equal(defaults.width, 4.5);
  const invalid = theme({
    '--voice-wave-frequency': 'no',
    '--voice-wave-speed': 'Infinity',
    '--voice-wave-width': '-4',
  });
  assert.equal(invalid.frequency, 0.02);
  assert.equal(invalid.speed, 1);
  assert.equal(invalid.width, 2);
  assert.equal(theme({ '--voice-wave-speed': '100' }).speed, 1.5);
});
