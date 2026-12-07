import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { stripProviderCitationMarkers } from './provider-citations.ts';

const citation = '\uE200cite\uE202turn1view0\uE202turn1view3\uE201';

describe('provider citation display text', () => {
  it('removes the native marker seen in a generated answer, retaining its claim', () => {
    assert.equal(
      stripProviderCitationMarkers(`Materials have different roles.${citation}`),
      'Materials have different roles.',
    );
  });

  it('hides every growing prefix of a native citation until ordinary prose resumes', () => {
    for (let length = 1; length <= citation.length; length++) {
      assert.equal(stripProviderCitationMarkers(`Answer.${citation.slice(0, length)}`), 'Answer.');
    }
    assert.equal(
      stripProviderCitationMarkers(`Answer.${citation} Next thought.`),
      'Answer. Next thought.',
    );
  });

  it('handles file citations, escaped delimiters and consecutive references', () => {
    const file = '\uE200filecite\uE202turn0file0\uE201';
    const escaped = String.raw`\ue200cite\ue202turn0search0\ue201`;
    assert.equal(stripProviderCitationMarkers(`A${file}${escaped}${citation}B`), 'AB');
    for (const marker of [file, escaped]) {
      const start = marker.startsWith('\\u') ? 6 : 1;
      for (let length = start; length <= marker.length; length++) {
        assert.equal(stripProviderCitationMarkers(`A${marker.slice(0, length)}`), 'A');
      }
    }
  });

  it('does not swallow ordinary prose after an unfinished citation', () => {
    assert.equal(
      stripProviderCitationMarkers('Answer.\uE200cite\uE202turn0search0\nNext paragraph.'),
      'Answer.\nNext paragraph.',
    );
    for (let length = 1; length <= citation.length; length++) {
      assert.equal(
        stripProviderCitationMarkers(`Answer.${citation.slice(0, length)} Next thought.`),
        'Answer. Next thought.',
      );
    }
  });

  it('removes legacy references and delimiter-less citation runs', () => {
    assert.equal(
      stripProviderCitationMarkers('A【4:0†source】B citeturn1view0turn1view3 C'),
      'AB  C',
    );
  });

  it('preserves source links, readable references, notation and unrelated private-use text', () => {
    const text =
      '[Studio](https://example.com/classes?ref=citeturn1view0) [1] 4:0 † 【注】\n' +
      'cite a source, turn1view0, \uE000custom\uE001, \uE200unknown\uE202value\uE201';
    assert.equal(stripProviderCitationMarkers(text), text);
  });

  it('is idempotent', () => {
    const once = stripProviderCitationMarkers(`Answer.${citation} [Source](https://example.com)`);
    assert.equal(stripProviderCitationMarkers(once), once);
  });
});
