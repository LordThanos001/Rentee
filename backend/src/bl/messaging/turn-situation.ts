/**
 * States the situation of THIS turn to the agent, in words, instead of leaving
 * it to infer one from a JSON blob.
 *
 * `metadata.channel` used to reach the model only inside
 * `<internal_request_metadata>` with no directive attached — so the one fact
 * that decides whether rendering is appropriate arrived as trivia. The
 * presentation contract answers "how do screens work here"; this answers "who
 * is on the other end of this particular turn".
 *
 * Channel-derived defaults state facts and leave rendering judgment with the
 * agent. A trusted presentation capability may also state a hard UI boundary;
 * that wording mirrors the tool grants enforced for the same run.
 *
 * **Delivered as a model middleware, never appended to the query text.** The
 * query becomes the canonical user message in conversation history
 * (`TurnInputProcessor`), so anything folded into it is persisted AS the
 * visitor's own words — and surfaces wherever those words are displayed, like
 * the turn rail's title. Per-turn context belongs in `transformParams`, which
 * shapes the outgoing request and leaves history alone; `<ui_state>` uses the
 * same mechanism for the same reason.
 */

import { channelHasLiveScreen, type TurnChannel } from '../../ws/resolve-turn-channel.ts';
import type { SessionPresentationLocale } from '../../../../shared/index.ts';
import type { StableUiLocalizationStatus } from '../../ws/agent-session.ts';

/**
 * Someone is waiting in silence while this turn runs, and unlike a screen there
 * is nothing for them to watch. Stated here rather than in the tool description
 * alone, because the decision to speak belongs to the turn, not to the tool.
 */
const WAITING_LISTENER_NOTE =
  'They are waiting in silence while you work: if this turn takes a while, call report_progress ' +
  'once you have actually finished something they would care about.';

/** Every channel whose caller hears the answer rather than reading it. */
function isSpokenChannel(channel: TurnChannel): boolean {
  return channel === 'voice' || channel === 'phone';
}

export function formatTurnSituation(
  channel: TurnChannel | undefined,
  presentation?: {
    screenContext: 'live' | 'absent';
    uiEffects: 'allowed' | 'forbidden';
    voiceOutput?: 'streamed';
  },
): string {
  if (!channel) {
    return '';
  }
  const situation = situationFor(channel, presentation);
  // Appended here rather than inside each spoken branch, so a channel added
  // later — a telephone call above all — cannot quietly lose it by returning
  // its own sentence first.
  const stated =
    isSpokenChannel(channel) && presentation?.voiceOutput !== 'streamed'
      ? `${situation} ${WAITING_LISTENER_NOTE}`
      : situation;
  return ['<turn_situation>', stated, '</turn_situation>'].join('\n');
}

function situationFor(
  channel: TurnChannel,
  presentation?: {
    screenContext: 'live' | 'absent';
    uiEffects: 'allowed' | 'forbidden';
    voiceOutput?: 'streamed';
  },
): string {
  const hasLiveScreen = presentation
    ? presentation.screenContext === 'live'
    : channelHasLiveScreen(channel);
  const uiEffectsAllowed = presentation?.uiEffects !== 'forbidden';

  // Before the generic screenless branch: that branch's advice ("a complete,
  // well-formatted written answer") is right for an HTTP or MCP caller reading
  // markdown and wrong for someone holding a phone to their ear.
  if (channel === 'phone') {
    return 'The caller is on a telephone call — they hear your words spoken aloud and see nothing. Answer in short spoken sentences. No markdown, no lists, no URLs read aloud. Spell out critical details (names, dates, amounts), and spell anything that has to be exact — an address, an email — slowly enough to be written down. There is no way to text or email something to a caller, so never offer one. Never mention screens or anything visual.';
  }
  if (channel === 'voice' && !hasLiveScreen) {
    return uiEffectsAllowed
      ? 'This request was spoken and there is NO live screen. Answer completely in speech; any structured content reaches the caller only as its markdown fallback.'
      : 'This request was spoken and there is NO live screen. Answer completely in speech; do not render or change any UI.';
  }
  if (!hasLiveScreen) {
    if (!uiEffectsAllowed) {
      return `This request came over ${channel}. There is NO live screen and UI effects are unavailable. Give a complete written answer without rendering or changing UI.`;
    }
    return `This request came over ${channel}. There is NO live screen: anything you render reaches the caller only as its markdown fallback. Prefer a complete, well-formatted written answer; render only when structured content genuinely is the best answer.`;
  }
  if (channel === 'voice') {
    return uiEffectsAllowed
      ? 'This request was spoken. The visitor has a live screen, and the screen remains the answer: render what they should see, keep or compare, and give a brief spoken takeaway. For a question about earlier conversation or an existing artifact, retrieve the missing evidence with available history or inspection tools and return the verified answer. Greetings, readbacks and purely conversational replies may leave the screen unchanged.'
      : 'This request was spoken. The visitor can hear you and you may refer to the current screen, but you must not render or change UI.';
  }
  if (channel === 'screen') {
    return 'The visitor acted on the screen itself (a tap or a submit) rather than typing a question.';
  }
  return 'The visitor typed this while looking at the current screen.';
}

export function formatSessionLocaleSituation(
  locale: SessionPresentationLocale,
  stableUi: StableUiLocalizationStatus,
): string {
  return [
    '<session_locale>',
    `Current language: ${locale.messageLocale}. Formatting locale: ${locale.formatLocale}.`,
    'Use this language for replies, narration and authored screen content unless SetSessionLocale changes it.',
    stableUiSituation(stableUi),
    '</session_locale>',
  ].join('\n');
}

export function formatVoiceLocaleSituation(locale: SessionPresentationLocale): string {
  return [
    '<session_locale>',
    `The committed conversation language is ${locale.messageLocale}.`,
    'Speak in this language unless set_session_locale changes it.',
    '</session_locale>',
  ].join('\n');
}

function stableUiSituation(stableUi: StableUiLocalizationStatus): string {
  if (stableUi.status === 'active') {
    return 'Interface controls: current language is active.';
  }
  if (stableUi.status === 'source-fallback') {
    return 'Interface controls: translation unavailable; previous language retained. Do not claim they changed.';
  }
  if (stableUi.status === 'no-browser') {
    return 'Interface controls: no browser attached.';
  }
  return 'Interface controls: language update pending. Continue answering; do not claim these controls changed yet.';
}
