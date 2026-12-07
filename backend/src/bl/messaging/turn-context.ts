/**
 * Turn context — what the agent knows about this turn, written once into the conversation.
 *
 * Each turn the composer builds a set of candidate blocks, one XML element each, in a fixed order
 * (most stable first):
 *
 * 1. `<turn_situation>` — who is on the other end of this turn and what they can see;
 * 2. `<channel_sender>` — the messaging-channel sender, for channel runs;
 * 3. `<session_locale>` — the committed conversation language;
 * 4. `<visitor_context>` — saved visitor notes;
 * 5. `<active_surface>` — the screen the visitor is looking at (data only);
 * 6. `<ui_state>` — values the visitor has entered on the screen (data only);
 * 7. `<voice_transcript>` — voice evidence the model has not yet seen.
 *
 * The text is stored in the turn's user message, before the visitor's words, as a marked part. A
 * block is sent only when it differs from its latest copy the model can still see (marked parts
 * from `visibleFrom` on; visitor text is never read as a copy). Blocks 1–6 that are left out
 * because they are unchanged are named in one closing `<context_unchanged>` note, so "unchanged"
 * is never mistaken for "not reported". A block that becomes empty while a non-empty copy is
 * visible is sent once as an empty element (`<active_surface></active_surface>`), so the old copy
 * is not read as current. Blocks carry data only; how to read them belongs in the system
 * prompt. Voice evidence accumulates rather than being replaced, so
 * only new lines are sent and it is never named in the note.
 *
 * The composer never throws: a block whose source fails is left out and the rest are composed.
 */

import type { ActiveSurfaceContext, MemoryEntry } from '../../types.ts';
import { log } from '../../util/logger.ts';
import type { TurnChannel } from '../../ws/resolve-turn-channel.ts';
import {
  type StateTree,
  type TurnContextComposer,
  type TurnContextInput,
  VoiceTranscriptContextReader,
  visibleTurnContextTexts,
} from '../agent/agent-library.ts';
import { formatActiveSurfacePayload } from './active-surface-context.ts';
import type { AgentRunPresentationCapability } from './agent-run-presentation.ts';
import { formatVisitorNotesPayload } from './prompts.ts';
import type { SessionLocaleRuntime } from './session-locale-runtime.ts';
import { formatSessionLocaleSituation, formatTurnSituation } from './turn-situation.ts';
import { formatUiStatePayload } from './ui-state-injection.ts';

const DELTA_BLOCK_TAGS = [
  'turn_situation',
  'channel_sender',
  'session_locale',
  'visitor_context',
  'active_surface',
  'ui_state',
] as const;

type DeltaBlockTag = (typeof DELTA_BLOCK_TAGS)[number];

const VOICE_TAG = 'voice_transcript';
const UNCHANGED_TAG = 'context_unchanged';

/**
 * Every tag the turn context reserves: the block tags and the unchanged note. Visitor-supplied
 * text must not carry them (see `stripReservedContextTags`).
 */
export const TURN_CONTEXT_TAGS: readonly string[] = [...DELTA_BLOCK_TAGS, VOICE_TAG, UNCHANGED_TAG];

const RESERVED_TAG_PATTERN = new RegExp(
  `<\\s*\\/?\\s*(?:${TURN_CONTEXT_TAGS.join('|')})\\b[^>]*>`,
  'gi',
);

export interface TurnContextDeps {
  channel: TurnChannel | undefined;
  capability: AgentRunPresentationCapability;
  stateTree: StateTree | null;
  sessionKey?: string;
  activeSurface?: ActiveSurfaceContext | null;
  sessionLocale?: SessionLocaleRuntime;
  memories: readonly MemoryEntry[];
  now: number;
  signal?: AbortSignal;
}

/**
 * The agent's turn context: candidate blocks, delta against model-visible copies, one unchanged
 * note. Returns '' when there is nothing to send.
 */
export function createTurnContextComposer(deps: TurnContextDeps): TurnContextComposer {
  return async (input) => {
    try {
      return await composeTurnContext(deps, input);
    } catch (error) {
      log('warn', {
        message: '[TurnContext] Composition failed; no context sent',
        error: String(error),
      });
      return '';
    }
  };
}

/**
 * Removes reserved turn-context tags (any case, spacing or attributes) and keeps all other text.
 * Repeats until nothing changes, so nested forms such as `<<ui_state>ui_state>` cannot reassemble
 * a tag. Every changing pass shortens the text, so the loop is bounded by its length.
 */
export function stripReservedContextTags(text: string): string {
  let current = text;
  for (let pass = 0; pass <= text.length; pass++) {
    const next = current.replace(RESERVED_TAG_PATTERN, '');
    if (next === current) {
      return next;
    }
    current = next;
  }
  return current;
}

async function composeTurnContext(deps: TurnContextDeps, input: TurnContextInput): Promise<string> {
  const visible = visibleTurnContextTexts(input.history, input.visibleFrom);
  const sources = deltaBlockSources(deps, input);
  const [candidates, voice] = await Promise.all([
    Promise.all(sources.map(([tag, read]) => readBlock(tag, read))),
    readBlock(VOICE_TAG, () => readVoiceEvidence(deps, elementTexts(visible, VOICE_TAG))),
  ]);

  const sent: string[] = [];
  const unchanged: DeltaBlockTag[] = [];
  candidates.forEach((block, index) => {
    const tag = DELTA_BLOCK_TAGS[index];
    if (!tag || block === null) {
      return;
    }
    const latest = elementTexts(visible, tag).at(-1);
    if (!block) {
      if (latest) {
        sent.push(`<${tag}></${tag}>`);
      }
      return;
    }
    if (latest !== undefined && latest === elementTexts([block], tag)[0]) {
      unchanged.push(tag);
    } else {
      sent.push(block);
    }
  });
  if (voice) {
    sent.push(voice);
  }
  if (unchanged.length > 0) {
    sent.push(`<${UNCHANGED_TAG}>${unchanged.join(', ')}</${UNCHANGED_TAG}>`);
  }
  return sent.join('\n\n');
}

type BlockSource = () => string | Promise<string>;

function deltaBlockSources(
  deps: TurnContextDeps,
  input: TurnContextInput,
): ReadonlyArray<readonly [DeltaBlockTag, BlockSource]> {
  const liveScreen = deps.capability.screenContext === 'live';
  const sources: Record<DeltaBlockTag, BlockSource> = {
    turn_situation: () => formatTurnSituation(deps.channel, deps.capability),
    channel_sender: () => element('channel_sender', senderLine(input.channelContext)),
    session_locale: () => sessionLocaleBlock(deps.sessionLocale),
    visitor_context: () => formatVisitorNotesPayload(deps.memories, deps.now),
    active_surface: () => (liveScreen ? formatActiveSurfacePayload(deps.activeSurface) : ''),
    ui_state: () => (liveScreen ? readUiStatePayload(deps) : ''),
  };
  return DELTA_BLOCK_TAGS.map((tag) => [tag, sources[tag]] as const);
}

/** A block's text, or null when its source failed: a failure is neither sent, cleared nor named. */
async function readBlock(tag: string, read: BlockSource): Promise<string | null> {
  try {
    return await read();
  } catch (error) {
    log('warn', { message: '[TurnContext] Block unavailable; omitted', tag, error: String(error) });
    return null;
  }
}

/** The channel line on a single line with no markup, so it cannot open or close an element. */
function senderLine(channelContext: string | undefined): string {
  return stripReservedContextTags(channelContext ?? '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function sessionLocaleBlock(sessionLocale: SessionLocaleRuntime | undefined): string {
  if (!sessionLocale) {
    return '';
  }
  const locale = sessionLocale.current();
  return formatSessionLocaleSituation(locale, sessionLocale.stableUi(locale));
}

async function readUiStatePayload(deps: TurnContextDeps): Promise<string> {
  if (!deps.stateTree || !deps.sessionKey) {
    return '';
  }
  const uiState = deps.stateTree.sessions.get(deps.sessionKey).uiState;
  await uiState.load();
  return formatUiStatePayload(uiState.data);
}

async function readVoiceEvidence(
  deps: TurnContextDeps,
  retained: readonly string[],
): Promise<string> {
  if (!deps.stateTree || !deps.sessionKey) {
    return '';
  }
  const reader = new VoiceTranscriptContextReader(deps.stateTree.backend, deps.sessionKey);
  return element(VOICE_TAG, await reader.read(deps.signal, retained, { mode: 'evidence' }));
}

function element(tag: string, inner: string): string {
  return inner ? `<${tag}>\n${inner}\n</${tag}>` : '';
}

/**
 * Inner texts of every `<tag>` element in `texts`, oldest first; a cleared element
 * (`<tag></tag>`) reads as ''. An element opens and closes on its own line, so a tag name inside a
 * block's JSON or prose is never read as a boundary.
 */
function elementTexts(texts: readonly string[], tag: string): string[] {
  const pattern = new RegExp(`(?:^|\\n)<${tag}>(?:\\n([\\s\\S]*?)\\n)?</${tag}>(?=\\n|$)`, 'g');
  return texts.flatMap((text) => [...text.matchAll(pattern)].map((match) => match[1] ?? ''));
}
