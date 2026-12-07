/**
 * Deployed voice tool bridge — vocabulary + `TurnPort` adapter that wire the
 * shared `VoiceToolExecutorCore` onto this runtime's real turn machinery.
 * `handle_request` starts a REAL session turn (via the VoiceTurnGateway
 * the ws voice gateway adapts over MessageProcessor), indistinguishable from
 * an omnibox send: same responseId flow, same broadcast/logging path
 * (the attachment supplies `metadata.channel` for downstream attribution).
 */
import { readVisitorContextUpdate } from '../../../shared/visitor-context.ts';
import { visitorContextLearning } from '../bl/messaging/prompts.ts';
import type {
  RoleTools,
  StartTurnOutcome,
  TurnPort,
  VoiceToolVocabulary,
} from '../../vendor/agentplace-voice/voice-tool-executor.ts';
import type { VoiceClientLink } from '../../vendor/agentplace-voice/realtime-session-manager.ts';
import type { VoiceToolResult } from '../../vendor/agentplace-voice/voice-tool-contracts.ts';
import type { SessionPresentationLocale } from '../../../shared/index.ts';
import type { PresentationTarget } from '../../../shared/ws-protocol.ts';

/** The six front-desk tool names mapped onto the shared executor core's
 *  role-neutral vocabulary. */
export const DEPLOYED_VOICE_VOCABULARY: VoiceToolVocabulary = {
  forwardName: 'handle_request',
  answerName: 'answer_pending_action',
  recallName: 'recall_conversation',
  statusName: 'get_session_status',
  abortName: 'abort_current_run',
  endName: 'end_voice_session',
  descriptions: {
    handle_request:
      'Handle a request for new explanation, analysis, comparison, screen edits, current business state, capability or action, including requests about the current artifact. Do not call merely to read or rephrase a fact already explicit in delivered conversation or the validated current screen. Use a brief preamble only when the operation will be noticeable. The preamble only acknowledges — it never predicts the result, refuses, or describes how the work happens. Returns at once; the run result arrives later and establishes the outcome. If work is already in progress the request may queue.',
    recall_conversation:
      'Search earlier parts of THIS session that are not in your context. Use it when the visitor references something from earlier. Returns quotes of what was actually said — history, not proof that a fact is still current. Requests that require fresh state or act on the world still use handle_request.',
    get_session_status: 'Check how the current request is going and what changed recently.',
    abort_current_run:
      'Stop the work in progress. Call when the visitor asks to stop, cancel, or change course. To redirect: call this, then use handle_request for the new instruction.',
    answer_pending_action:
      'Answer a choice the front desk explicitly asked and armed (the pending action in your context). ONLY for that pending question. Never for filling or changing forms, fields, or anything else the visitor sees — use handle_request for those requests. Pass the VALUE of the option the visitor chose; free text is allowed when no option matches a text question.',
    end_voice_session:
      'End this voice session. Call as soon as the visitor says goodbye or asks to stop talking — do not say goodbye yet: the tool returns you one final turn, and that turn is where you give one brief farewell.',
  },
};

/**
 * The slice of the session's turn machinery the voice bridge needs —
 * structural so the executor core never touches MessageProcessor/AgentSession
 * directly (the gateway supplies the adapter).
 */
export interface VoiceTurnGateway {
  /** Starts a real session turn — same path as an omnibox send. */
  startTurn(
    content: string,
    context?: {
      metadata: Record<string, unknown>;
      presentationTarget: PresentationTarget | undefined;
    },
  ): Promise<{ queued: boolean; responseId: string }>;
  abortRun(responseId: string): Promise<void>;
  activeResponseId(): string | undefined;
  sessionStatus(): string;
  /** Free-text keyword search over this session's earlier turns, for the
   *  `recall_conversation` tool. */
  searchHistory(query: string): Promise<string>;
}

export interface TurnPortDeps {
  turns: VoiceTurnGateway;
  /** Reports a started run so its response stream can attach by responseId. */
  onRunStarted: (responseId: string) => void;
}

/** The exact message `MessageProcessor.handleMessageSend` throws when the
 *  session's one-deep queue already holds a pending message — the only throw
 *  `createTurnPort` treats as `'busy'`; every other error rethrows. */
const QUEUE_FULL_MESSAGE = 'Message already pending';

/**
 * Adapts this runtime's `VoiceTurnGateway` to the shared executor core's
 * `TurnPort`. `opts.resume` (accepted by `TurnPort.startTurn`) is
 * intentionally never read — the deployed runtime has no resumeToolResults
 * path (that is a builder-only capability), so an answer always forwards as
 * a plain new turn, same as before this migration.
 */
export function createTurnPort(deps: TurnPortDeps): TurnPort {
  return {
    startTurn: async (text): Promise<StartTurnOutcome> => {
      try {
        const result = await deps.turns.startTurn(text);
        if (result.queued) {
          return { status: 'queued', runId: result.responseId };
        }
        deps.onRunStarted(result.responseId);
        return { status: 'started', runId: result.responseId };
      } catch (error) {
        if (error instanceof Error && error.message === QUEUE_FULL_MESSAGE) {
          return { status: 'busy' };
        }
        throw error;
      }
    },
    abortActiveRun: async () => {
      const responseId = deps.turns.activeResponseId();
      if (!responseId) {
        return false;
      }
      await deps.turns.abortRun(responseId);
      return true;
    },
    sessionStatus: () => deps.turns.sessionStatus(),
    searchHistory: (query) => deps.turns.searchHistory(query),
  };
}

const REMEMBER_THIS_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    operation: { type: 'string', enum: ['upsert', 'remove', 'clear'] },
    id: { type: 'string', description: 'Existing visitor note ID for amendment or removal.' },
    summary: {
      type: 'string',
      description:
        'ONE short third-person sentence stating the fact to remember, e.g. "The visitor is vegetarian." ',
    },
  },
  additionalProperties: false,
};

const REMEMBER_THIS_DESCRIPTION =
  visitorContextLearning('remember_this') +
  ' Use upsert (the default) with summary to add, or with id to amend; remove needs id; clear forgets all. The bank holds 15 facts of at most 500 characters.';

const NOTED_RESULT: VoiceToolResult = {
  outcome: { status: 'completed', result: 'browser-memory-update-requested-not-confirmed' },
  speak: false,
};
const INVALID_MEMORY_UPDATE_RESULT: VoiceToolResult = {
  outcome: { status: 'needs-input', reason: 'invalid-visitor-context-update' },
  speak: false,
};

/**
 * Requests an update to the same browser context used by typed turns.
 * Delivery is not a storage acknowledgement; this tool does not initiate speech.
 */
export function createMemoryRoleTools(events: Pick<VoiceClientLink, 'send'>): RoleTools {
  return {
    definitions: [
      {
        type: 'function',
        name: 'remember_this',
        description: REMEMBER_THIS_DESCRIPTION,
        parameters: REMEMBER_THIS_PARAMETERS,
      },
    ],
    execute: async (name, args) => {
      if (name !== 'remember_this') {
        return null;
      }
      const update = readVisitorContextUpdate(args);
      if (!update) {
        return INVALID_MEMORY_UPDATE_RESULT;
      }
      events.send({ type: 'voice.memory', ...update });
      return NOTED_RESULT;
    },
  };
}

const SET_SESSION_LOCALE_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    locale: {
      type: 'string',
      description: 'One canonical BCP-47 language tag, such as fr, ru, or pt-BR.',
    },
    evidence: {
      type: 'string',
      enum: ['explicit', 'conversation'],
      description:
        'explicit: the visitor directly requests a language. conversation: their own utterance clearly changes language.',
    },
  },
  required: ['locale', 'evidence'],
  additionalProperties: false,
};

interface VoiceLocaleRoleToolsOptions {
  hasScreen: boolean;
  liveVoiceLocale: boolean;
  propose(locale: string, source: 'explicit' | 'conversation'): Promise<SessionPresentationLocale>;
}

export function createLocaleRoleTools(options: VoiceLocaleRoleToolsOptions): RoleTools {
  return {
    definitions: [
      {
        type: 'function',
        name: 'set_session_locale',
        description:
          'Set the shared language for speech and authored screen content. Before replying, ' +
          "call for a direct language request or when the visitor's own utterance clearly changes " +
          'language, including an unambiguous one-word greeting. A previous manual choice does not ' +
          'prevent a later conversational switch. Quoted material, names, places, code, links, ' +
          'ambiguous tokens such as “OK” and mixed-language fragments alone are not switch evidence. ' +
          'Continue in the returned language without preparation narration; follow the result ' +
          'for screen updates and live-speech limitations.',
        parameters: SET_SESSION_LOCALE_PARAMETERS,
      },
    ],
    execute: async (name, args) => {
      if (name !== 'set_session_locale') {
        return null;
      }
      const locale = canonicalLocale(args['locale']);
      const evidence = args['evidence'];
      const keys = Object.keys(args);
      const exactShape = keys.length === 2 && keys.includes('locale') && keys.includes('evidence');
      if (!exactShape || !locale || (evidence !== 'explicit' && evidence !== 'conversation')) {
        return {
          outcome: { status: 'needs-input', reason: 'invalid-locale-proposal' },
          speak: false,
        };
      }
      const committed = await options.propose(locale, evidence);
      return {
        outcome: {
          status: 'completed',
          result: 'locale-committed',
          value:
            `Conversation language is ${committed.messageLocale}. ` +
            (options.liveVoiceLocale
              ? 'You may briefly acknowledge in this language now, without waiting for screen translations. '
              : 'This voice connection cannot reliably apply a new language live. Explain that limitation; do not restart or end the call automatically. ') +
            (options.hasScreen
              ? "You must also use handle_request with the visitor's full request and ask the agent " +
                'to update the active screen in this language. Wait for its result before claiming the screen changed.'
              : 'There is no screen to update. Do not claim the switch is complete unless speech follows the committed language.'),
        },
        speak: true,
      };
    },
  };
}

export function composeRoleTools(...sets: RoleTools[]): RoleTools {
  return {
    definitions: sets.flatMap((set) => set.definitions),
    execute: async (name, args) => {
      for (const set of sets) {
        const result = await set.execute(name, args);
        if (result) {
          return result;
        }
      }
      return null;
    },
  };
}

function canonicalLocale(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() !== value) {
    return null;
  }
  try {
    const canonical = Intl.getCanonicalLocales(value);
    return canonical.length === 1 && canonical[0] === value ? value : null;
  } catch {
    return null;
  }
}
