import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildSessionWsUrl } from './api-url.ts';
import { readAttachmentLocale } from '../../../../../shared/localization.ts';

describe('attachment URL factories', () => {
  for (const path of ['/ws', '/voice'] as const) {
    for (const baseUrl of [
      'http://localhost:3000',
      'https://agent.run.example',
      'wss://custom.example',
    ]) {
      it('round-trips browser session and language for ' + baseUrl + path, () => {
        const locale = { locale: 'zh-Hant-TW', source: 'explicit' as const };
        const url = new URL(
          buildSessionWsUrl({ path, baseUrl, agentSessionId: 'session', locale }),
        );
        assert.equal(url.pathname, path);
        assert.equal(url.searchParams.get('agent_session_id'), 'session');
        assert.deepEqual(readAttachmentLocale(url.searchParams), locale);
        assert.equal(url.protocol, baseUrl.startsWith('http:') ? 'ws:' : 'wss:');
      });
    }
  }

  it('does not send browser identity or language into a simulated phone call', () => {
    const url = new URL(
      buildSessionWsUrl({
        path: '/voice',
        baseUrl: 'https://agent.example',
        agentSessionId: 'browser',
        locale: { locale: 'fr', source: 'explicit' },
        phoneSimulation: true,
      }),
    );
    assert.equal(url.searchParams.toString(), 'phone_sim=1');
  });

  it('preserves clients without a language candidate', () => {
    const url = new URL(
      buildSessionWsUrl({ path: '/ws', baseUrl: 'https://agent.example', agentSessionId: null }),
    );
    assert.equal(url.search, '');
  });
});
