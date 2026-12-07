import { it } from 'node:test';
import assert from 'node:assert/strict';
import Settings from './settings.ts';

it('distinguishes optional settings from required connection settings', () => {
  const settings = new Settings();
  const key = 'AGENT_SETTINGS_TEST_VALUE';
  assert.equal(settings.getSecret(key), undefined);
  assert.throws(() => settings.requireSecret(key), /environment variable is required/);
  settings.configuration[key] = 'configured';
  assert.equal(settings.requireSecret(key), 'configured');
});

it('reads boolean settings from environment string values', () => {
  const settings = new Settings();
  for (const [value, expected] of [
    ['true', true],
    ['1', true],
    ['false', false],
    ['0', false],
  ] as const) {
    settings.configuration['AGENT_SETTINGS_TEST_BOOLEAN'] = value;
    assert.equal(settings.getBooleanSecret('AGENT_SETTINGS_TEST_BOOLEAN'), expected);
  }
});

it('uses the same environment fallback and configuration precedence for boolean settings', (t) => {
  const key = 'AGENT_SETTINGS_TEST_FALLBACK';
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  process.env[key] = 'true';
  const settings = new Settings();
  assert.equal(settings.getBooleanSecret(key), true);
  settings.configuration[key] = 'false';
  assert.equal(settings.getBooleanSecret(key), false);
});
