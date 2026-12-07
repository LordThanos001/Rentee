import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readAttachmentLocale, writeAttachmentLocale } from './localization.ts';

describe('browser attachment locale', () => {
  it('round-trips a canonical script and region without changing session identity', () => {
    const query = new URLSearchParams('agent_session_id=session');
    writeAttachmentLocale(query, { locale: 'zh-Hant-TW', source: 'explicit' });
    assert.deepEqual(readAttachmentLocale(new URLSearchParams(query.toString())), {
      locale: 'zh-Hant-TW',
      source: 'explicit',
    });
    assert.equal(query.get('agent_session_id'), 'session');
    writeAttachmentLocale(query);
    assert.equal(readAttachmentLocale(query), undefined);
  });

  it('canonicalizes valid wire tags', () => {
    assert.deepEqual(
      readAttachmentLocale(new URLSearchParams('locale=fr-ca&localeSource=navigator')),
      { locale: 'fr-CA', source: 'navigator' },
    );
  });

  for (const query of [
    'locale=fr',
    'localeSource=explicit',
    'locale=&localeSource=explicit',
    'locale=fr&localeSource=default',
    'locale=fr&localeSource=conversation',
    'locale=en_US&localeSource=explicit',
    'locale=fr&locale=de&localeSource=explicit',
    'locale=fr&localeSource=explicit&localeSource=navigator',
    `locale=${'a'.repeat(129)}&localeSource=explicit`,
  ]) {
    it('rejects invalid locale pair: ' + query.slice(0, 65), () => {
      assert.throws(
        () => readAttachmentLocale(new URLSearchParams(query)),
        /Invalid attachment locale/,
      );
    });
  }
});
