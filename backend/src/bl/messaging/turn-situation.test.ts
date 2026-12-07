import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  formatSessionLocaleSituation,
  formatTurnSituation,
  formatVoiceLocaleSituation,
} from './turn-situation.ts';

describe('formatTurnSituation — a listener who is waiting', () => {
  it('tells a spoken turn that someone is waiting in silence', () => {
    const situation = formatTurnSituation('voice');

    assert.match(situation, /waiting in silence/);
    assert.match(situation, /report_progress/);
  });

  it('tells a call the same, whatever its own sentence says', () => {
    // A telephone channel states its own situation first; the note must survive
    // that, because a caller has nothing at all to look at while work runs.
    const situation = formatTurnSituation('phone');

    assert.match(situation, /waiting in silence/);
  });

  it('says nothing of the sort to someone reading a screen', () => {
    for (const channel of ['omnibox', 'screen', 'http', 'mcp'] as const) {
      assert.doesNotMatch(
        formatTurnSituation(channel),
        /report_progress/,
        `${channel} shows its work as it happens`,
      );
    }
  });
});

describe('formatTurnSituation', () => {
  it('tells a screenless caller that a render only reaches them as markdown', () => {
    const text = formatTurnSituation('mcp');
    assert.match(text, /NO live screen/);
    assert.match(text, /markdown fallback/);
  });

  it('uses the same live-voice guidance for inferred and explicit screen authority', () => {
    assert.strictEqual(
      formatTurnSituation('voice'),
      formatTurnSituation('voice', { screenContext: 'live', uiEffects: 'allowed' }),
    );
    assert.notStrictEqual(
      formatTurnSituation('voice'),
      formatTurnSituation('voice', { screenContext: 'live', uiEffects: 'forbidden' }),
    );
  });

  it('uses trusted presentation authority for screenless voice', () => {
    const text = formatTurnSituation('voice', {
      screenContext: 'absent',
      uiEffects: 'forbidden',
    });
    assert.match(text, /NO live screen/);
    assert.match(text, /do not render or change any UI/);
    assert.doesNotMatch(text, /looking at a screen/);
  });

  it('distinguishes a screen action from a typed question', () => {
    assert.match(formatTurnSituation('screen'), /acted on the screen itself/);
    assert.match(formatTurnSituation('omnibox'), /typed this/);
  });

  it('gives a phone caller a spoken contract, not the written-answer one', () => {
    const text = formatTurnSituation('phone', {
      screenContext: 'absent',
      uiEffects: 'forbidden',
    });
    assert.match(text, /telephone call/);
    assert.match(text, /short spoken sentences/);
    // The two prompts in the phone path must not disagree about what the line
    // can do. The spoken persona says texting is not a channel; this one told
    // the agent to offer it, so a caller could be promised a message that no
    // part of the system can send.
    assert.match(text, /never offer one/);
    assert.strictEqual(/offer to text/.test(text), false);
    assert.strictEqual(
      /well-formatted written answer/.test(text),
      false,
      'the generic screenless branch would tell a caller to write markdown at them',
    );
  });

  it('says nothing at all when the channel is unknown', () => {
    assert.strictEqual(formatTurnSituation(undefined), '');
  });

  it('never contradicts the presentation contract by forbidding a render outright', () => {
    for (const channel of ['voice', 'omnibox', 'screen', 'http', 'mcp'] as const) {
      assert.strictEqual(
        /never render|do not render/i.test(formatTurnSituation(channel)),
        false,
        `${channel} states a fact; the decision stays with the agent`,
      );
    }
  });
});

describe('turn situation delivery', () => {
  it('rides the marked turn context, never the visitor text', async () => {
    // A turn's query text becomes the canonical user message in conversation
    // history, so a situation block folded into it would be persisted as the
    // visitor's own words — and show up wherever those are displayed, such as
    // the turn rail's title. The composer writes it into its own marked part.
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const messagingSource = readFileSync(
      fileURLToPath(new URL('./messaging.service.ts', import.meta.url)),
      'utf8',
    );
    const composerSource = readFileSync(
      fileURLToPath(new URL('./turn-context.ts', import.meta.url)),
      'utf8',
    );

    assert.match(
      messagingSource,
      /turnContext: createTurnContextComposer\(/,
      'run construction must hand the composer to the turn input',
    );
    assert.match(
      composerSource,
      /turn_situation: \(\) => formatTurnSituation\(/,
      'the situation block must be composed into the turn context',
    );
    assert.strictEqual(
      /parts\.push\(situation\)/.test(messagingSource),
      false,
      "appending it to the query text persists it as the visitor's own words",
    );
  });
});

describe('session locale situation', () => {
  it('projects message and formatting locales independently of pending controls', () => {
    const text = formatSessionLocaleSituation(
      { messageLocale: 'fr', formatLocale: 'fr-CA', source: 'conversation', revision: 2 },
      { status: 'pending', attachmentCount: 1 },
    );
    assert.match(text, /Current language: fr\./);
    assert.match(text, /Formatting locale: fr-CA\./);
    assert.match(text, /pending/);
  });

  it('states acknowledged and fallback stable UI without changing locale authority', () => {
    const locale = {
      messageLocale: 'de',
      formatLocale: 'de-DE',
      source: 'conversation' as const,
      revision: 3,
    };
    assert.match(
      formatSessionLocaleSituation(locale, { status: 'active', attachmentCount: 1 }),
      /current language is active/,
    );
    assert.match(
      formatSessionLocaleSituation(locale, {
        status: 'source-fallback',
        attachmentCount: 1,
        reason: 'generation-failed',
      }),
      /previous language retained/,
    );
  });

  it('projects the same language to voice regardless of how it was chosen', () => {
    for (const source of ['default', 'navigator', 'conversation', 'explicit'] as const) {
      const text = formatVoiceLocaleSituation({
        messageLocale: 'ru',
        formatLocale: 'ru-RU',
        source,
        revision: 4,
      });
      assert.match(text, /conversation language is ru\./);
    }
  });
});

it('does not request progress narration for automatically streamed voice turns', () => {
  const situation = formatTurnSituation('voice', {
    screenContext: 'live',
    uiEffects: 'allowed',
    voiceOutput: 'streamed',
  });
  assert.doesNotMatch(situation, /report_progress|waiting in silence/);
});
