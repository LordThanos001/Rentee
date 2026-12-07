import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { A2uiSurfaceContext } from '../surface-context.ts';
import type { A2uiSurfaceApi } from '../surface-context.ts';
import { useSendIntent } from './use-send-intent.ts';

describe('reading-component replies', () => {
  it('uses the enclosing surface without requiring a global messaging store', () => {
    const sent: string[] = [];
    let send = (_intent: string) => {};
    const api: A2uiSurfaceApi = {
      surfaceId: 'comparison',
      sendIntent: (intent) => sent.push(intent),
      getValue: () => undefined,
      setValue: () => assert.fail('a suggested reply must not write form values'),
      submit: () => assert.fail('a suggested reply must not submit a form'),
      dispatch: () => assert.fail('a plain reply remains a plain visitor utterance'),
      commitValue: () => assert.fail('a suggested reply must not commit a field'),
      errorsFor: () => [],
    };
    function Reader() {
      send = useSendIntent();
      return null;
    }
    renderToStaticMarkup(
      createElement(A2uiSurfaceContext.Provider, { value: api }, createElement(Reader)),
    );
    assert.deepStrictEqual(sent, []);
    send('Compare the two options');
    send('');
    assert.deepStrictEqual(sent, ['Compare the two options']);
  });

  it('allows standalone content inspection without an active conversation', () => {
    let send = (_intent: string) => {};
    function Reader() {
      send = useSendIntent();
      return null;
    }
    assert.doesNotThrow(() => renderToStaticMarkup(createElement(Reader)));
    assert.doesNotThrow(() => send('A reply without a conversation'));
  });
});
