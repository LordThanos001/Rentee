import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('locale transitions cannot hide or remount the stage or its voice controls', () => {
  const shell = ['StageShell.tsx', 'StageLayout.tsx', 'StageVoice.tsx']
    .map((path) => readFileSync(new URL(path, import.meta.url), 'utf8'))
    .join('\n');
  assert.doesNotMatch(
    shell,
    /localizationCover|heldLocalization|localizationPreparing|setAttribute\('inert'/,
  );
  assert.doesNotMatch(shell, /useLocalization/);
  assert.match(shell, /<RealtimeVoiceSession[\s\S]*screenSelection=/);
  assert.match(shell, /<StageDock/);
  assert.match(shell, /<StageCanvasTransition pageKey=\{stage.view.key\}/);
  const transition = readFileSync(new URL('./StageCanvasTransition.tsx', import.meta.url), 'utf8');
  assert.match(transition, /<CanvasPage key=\{pageKey\}/);
});

test('localization failure UI is explicit-only and retries resolution, not page reload', () => {
  const status = readFileSync(
    new URL('../localization/LocalizationStatus.tsx', import.meta.url),
    'utf8',
  );
  const provider = readFileSync(
    new URL('../localization/LocalizationProvider.tsx', import.meta.url),
    'utf8',
  );
  assert.match(status, /!transition.explicit/);
  assert.match(status, /onClick=\{onRetry\}/);
  assert.match(provider, /store.retryResolution\(\)/);
  assert.doesNotMatch(status, /location.reload/);
});
