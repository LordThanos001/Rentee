import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VoiceCaptionDisplay } from './voice-caption-display.ts';

test('keeps independently delivered captions through brief audio gaps, then reveals work', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown: string[] = [];
  const display = new VoiceCaptionDisplay((text) => shown.push(text));
  display.setWorking(true);
  display.append('Here are your options.', true);
  t.mock.timers.tick(500);
  assert.equal(shown.at(-1), 'Here are your options.');
  display.setSpeaking(true);
  t.mock.timers.tick(3000);
  assert.equal(shown.at(-1), 'Here are your options.');
  display.setSpeaking(false);
  t.mock.timers.tick(400);
  display.setSpeaking(true);
  assert.equal(shown.at(-1), 'Here are your options.');
  display.setSpeaking(false);
  t.mock.timers.tick(1800);
  assert.equal(shown.at(-1), '');
  display.dispose();
});

test('new caption fragments refresh the hold independently of audio state', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown: string[] = [];
  const display = new VoiceCaptionDisplay((text) => shown.push(text));
  display.setWorking(true);
  display.append('First', true);
  t.mock.timers.tick(1500);
  display.append(' answer', false);
  t.mock.timers.tick(500);
  assert.equal(shown.at(-1), 'First answer');
  display.append('Another answer', true);
  assert.equal(shown.at(-1), 'Another answer');
  t.mock.timers.tick(1800);
  assert.equal(shown.at(-1), '');
});

test('idle speech remains readable until work begins, explicit reset clears admission text', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown: string[] = [];
  const display = new VoiceCaptionDisplay((text) => shown.push(text));
  display.append('I will prepare that.', true);
  display.setSpeaking(false);
  t.mock.timers.tick(5000);
  assert.equal(shown.at(-1), 'I will prepare that.');
  display.setWorking(true);
  t.mock.timers.tick(1800);
  assert.equal(shown.at(-1), '');
  display.append('Preparing…', true);
  display.clear();
  display.setWorking(false);
  assert.equal(shown.at(-1), '');
  display.append('Your comparison is ready.', true);
  t.mock.timers.tick(5000);
  assert.equal(shown.at(-1), 'Your comparison is ready.');
});

test('a later task terminal does not clear a fresh result caption from the voice channel', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown: string[] = [];
  const display = new VoiceCaptionDisplay((text) => shown.push(text));
  display.setWorking(true);
  display.append('I will prepare that.', true);
  display.clear();
  display.append('Your comparison is ready.', true);
  display.setWorking(false);
  t.mock.timers.tick(5000);
  assert.equal(shown.at(-1), 'Your comparison is ready.');
});

test('legacy listening boundaries start a fresh caption and teardown cancels expiry', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown: string[] = [];
  const display = new VoiceCaptionDisplay((text) => shown.push(text));
  display.append('Earlier reply');
  display.setSpeaking(false);
  display.append('New reply');
  assert.equal(shown.at(-1), 'New reply');
  display.setWorking(true);
  display.dispose();
  const count = shown.length;
  display.setSpeaking(false);
  display.append('Late caption', true);
  display.setWorking(false);
  display.clear();
  t.mock.timers.tick(5000);
  assert.equal(shown.length, count);
});
