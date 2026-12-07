import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createIntl, createIntlCache } from 'react-intl';
import { authoredNarration, formatNarrationLine, messageNarration } from './narration-line.ts';

test('formats stable narration with the active locale bundle', () => {
  const intl = createIntl(
    {
      locale: 'ru',
      messages: {
        'common.thinking': 'Думаю…',
        'narration.screenReady': 'Готовим экран…',
      },
    },
    createIntlCache(),
  );

  assert.equal(formatNarrationLine(messageNarration('thinking'), intl), 'Думаю…');
  assert.equal(formatNarrationLine(messageNarration('screenReady'), intl), 'Готовим экран…');
});

test('shows the research subject without a debug prefix or counters', () => {
  const intl = createIntl(
    {
      locale: 'en',
      messages: {},
    },
    createIntlCache(),
  );

  assert.equal(
    formatNarrationLine(
      messageNarration('researching', {
        currentSearch: 'Compare HVAC suppliers',
        searchCount: 3,
        sourceCount: 2,
      }),
      intl,
    ),
    'Compare HVAC suppliers',
  );
});

test('preserves producer-authored progress text', () => {
  const intl = createIntl({ locale: 'ja', messages: {} }, createIntlCache());

  assert.equal(
    formatNarrationLine(authoredNarration('火曜日に3件の空きがあります'), intl),
    '火曜日に3件の空きがあります',
  );
});

test('search uses the existing localized action label', () => {
  const intl = createIntl({ locale: 'en', messages: {} }, createIntlCache());
  assert.equal(formatNarrationLine(messageNarration('lookingUp'), intl), 'Searching the web…');
});
