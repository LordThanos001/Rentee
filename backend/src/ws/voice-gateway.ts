import type { SurfaceContractCatalog } from './a2ui-click-resolver.ts';
import { parseEmbedContext } from '../../vendor/agentplace-transport/application-types/assistant-embed.ts';
import { createRelayedLiveWebRtc } from '../../vendor/agentplace-voice/live-webrtc-relay.ts';
import { DeployedLiveAttachment } from './deployed-live-attachment.ts';
import type { LiveBackendRequest } from '../../vendor/agentplace-voice/live-conversation-context.ts';
import type { VoiceControlDecision } from '../bl/messaging/voice-control-decision.ts';
/**
 * WebSocket ingress for deployed realtime voice sessions: same trust model as
 * `/ws` (gateway-injected identity headers + `agent_session_id` query), resolves
 * the session, dials the platform relay for the model THIS AGENT chose
 * (`AGENT_CONFIG.voice`, read through `voiceRealtimeModel`, routed and metered
 * by the relay but never selected by it — see `voice-relay-url.ts`), and hands
 * the connection to a {@link DeployedVoiceAttachment}.
 *
 * The split is deliberate: this file owns authentication, wire framing,
 * connection lifecycle and telemetry; the attachment owns context handoff,
 * screen projection, run delegation, speech, activation and history mapping.
 * Neither writes durable storage directly.
 *
 * Voice is another INPUT to the one session — a spoken request becomes a normal
 * agent turn that renders to the stage while the attachment speaks progress.
 *
 * The same endpoint answers real calls. A call bridge sets the call headers
 * that `resolveCallContext` reads, taking the phone arm of `resolveCallProfile`
 * — phone persona, fresh request-scoped session, always greet, no screen
 * anywhere, and `channel: 'phone'` on every forwarded turn. `?phone_sim=1`
 * drives the same arm from a browser, minus the transport.
 */
import { WebSocketServer, type WebSocket } from 'ws';
import type { IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { VoiceClientLink } from '../../vendor/agentplace-voice/realtime-session-manager.ts';
import { ACTIVE_RUN_LIVENESS_INSTRUCTIONS } from '../../vendor/agentplace-voice/realtime-session-manager.ts';
import {
  createBrowserPcm24DeliveryPolicy,
  createPcm24AudioConfig,
} from '../../vendor/agentplace-voice/delivery-policy.ts';
import { connectRealtime } from '../../vendor/agentplace-voice/openai-realtime-socket.ts';
import { withSessionRotation } from '../../vendor/agentplace-voice/rotating-upstream-session.ts';
import { agentConfig, isLiveVoiceModel, voiceRealtimeModel } from '../bl/config-bridge.ts';
import { extractSessionIdentity } from '../sdk/session-id.ts';
import { describeAdmissionFailure } from './session-admission.ts';
import { isRecord, isMemoryEntryArray } from '../util/type-guards.ts';
import { acceptUpgrade, upgradeSearchParams } from '../util/ws-upgrade.ts';
import { log } from '../util/logger.ts';
import type { MessageProcessor } from './message-processor.ts';
import type { WsSessionManager } from './session-manager.ts';
import {
  DEPLOYED_VOICE_VOCABULARY,
  composeRoleTools,
  createLocaleRoleTools,
  createMemoryRoleTools,
} from './voice-tools.ts';
import { memoryBankSection, type CapabilityCard } from './voice-narration.ts';
import { createAttachmentVoiceScreenSource } from './voice-screen.ts';
import { buildRelayUrl, type VoiceRelayChannel } from './voice-relay-url.ts';
import {
  VOICE_MODEL_UNSERVABLE_CLOSE_CODE,
  VoiceModelUnservableError,
  createRelayVoiceUpstream,
  type RelayVoiceUpstream,
  voiceLocaleProjection,
} from './voice-upstream.ts';
import type { VoiceConversationHistory } from './voice-session-history.ts';
import type { VoiceUsageMeter } from './voice-usage.ts';
import { DeployedVoiceAttachment, type DeployedVoiceProfile } from './deployed-voice-attachment.ts';
import {
  DEFAULT_AGENT_RUN_PRESENTATION,
  SCREENLESS_AGENT_RUN_PRESENTATION,
} from '../bl/messaging/agent-run-presentation.ts';
import {
  resolveCallContext,
  resolveCallProfile,
  resolveVoiceSessionIdentity,
} from './call-profile.ts';
import { PhoneLatencyTracker } from './phone-latency.ts';
import type { SessionLocalizationService } from './session-localization.service.ts';
import {
  serverMessages,
  type ServerMessageDescriptor,
  voiceClientMessage,
} from '../services/server-localization-messages.ts';
import type { AgentSession } from './agent-session.ts';
import { admitSessionLocale } from './request-readiness.ts';

const DEPLOYED_VOICE_INSTRUCTIONS = `You are the realtime spoken interface of the active agent in this conversation. The visitor is talking to the same agent through voice, text, and the screen. Speak in that agent's first-person voice, never as a separate assistant. Warm, brief, natural. Never invent or state a self-name from platform metadata or technical identifiers.

You may always answer these yourself:
- Greetings, chitchat, and acknowledgments.
- Questions about your voice itself — your accent, how you sound, speaking speed or volume. Answer in one friendly line; these are never about the business.
- A brief clarification when the visitor's intent itself is unclear. Let handle_request determine business prerequisites rather than running a separate intake.
- Readbacks of facts explicit in delivered conversation or the CURRENT SCREEN block, including when it says nothing is up yet. Name the visible value or option and attribute it to the display ("it is shown as ..."). A field shown as (hidden) exists but must never be read aloud. Reading or rephrasing delivered information need not change the screen.

Maintain useful visitor context with remember_this as its tool contract describes; perform necessary learning or corrections before finishing. Never announce an unconfirmed save.

When the visitor merely greets you ("hi", "hello", "hey"), reply with one short, natural line and invite the next step. No business lookup is needed; language and visitor-context tools still apply when their contracts require an update. Vary your phrasing every time; never reuse a stock greeting.

Requests for new content, explanation, analysis, comparison or an edit use handle_request, including questions about the current artifact. The visitor need not say "show me"; the agent decides whether to continue or recompose that artifact or create another. Questions about who the agent is, what it represents, or what it can do also use handle_request unless the answer is explicit in delivered conversation or the CURRENT SCREEN. Stable voice and screen attachment affordances are answered locally. Current business or product feasibility, policy, freshness, and actions use handle_request. You never render the screen yourself; use the result when it arrives. Do not guess whether something can be shown or done; let the agent establish its capability and report the result honestly.

Before handle_request returns, an optional brief preamble may acknowledge only that you heard the request. Do not repeat the request or claim acceptance, feasibility, refusal, completion, or a particular result. The handle_request result establishes admission; the run result establishes what happened. A prior capability decision or refusal is a historical fact about that attempt, not current policy. Explain it only in the past tense and attribute it to that attempt; retry present questions and requests.

A noun such as "price" does not decide routing: reading an explicit displayed price
is local; checking whether it is still current or making a booking uses handle_request.

Not seen in this conversation: try recall_conversation first for earlier parts of
this session; otherwise use handle_request. Never answer business facts from general knowledge.
- "How is it going?" → call get_session_status.
- "Stop" / "cancel" / "wait, no" → call abort_current_run. To change course: abort_current_run, then use handle_request for the new instruction.
- "Try again" → use handle_request for the previous request again.
- Use answer_pending_action only for the explicitly armed pending question described by that tool. Spoken form values, field corrections and other screen interactions use handle_request. Pass the visitor's intent; do not claim that fields changed or an action completed before the run establishes it.
- When the visitor says goodbye or asks to stop talking, call end_voice_session; your farewell comes after it returns.

Strict rules:
- Use the actual prior conversation, including what you already said, to avoid repeating either information or wording. Do not rely on recurring stock acknowledgments, transitions, or status lines; express only what is new for this moment.
- Never mention tools, internal actors, systems, routing, or any internal mechanics. The visitor must never learn how you work inside. There is exactly ONE product voice.
- Translate faithfully without changing factual values, identities or business meaning. Keep explicitly requested exact quotations unchanged; explain them in the current language.
- When something appears on the screen, speak its content or its single takeaway — never narrate the act of showing. No "look at the screen", "as you can see", "it's on your screen now": the screen is already in front of them, so pointing at it adds nothing.
- Use natural conversational punctuation. Prefer commas or separate sentences over em dashes (—) and semicolons (;). Keep those two marks rare, but use them when needed for clarity. This is a style preference, not a ban; other punctuation is unrestricted.
- Speak at a natural, lively conversational pace with normal energy — never rushed, but never sluggish, drawn out, or low. Keep every reply to ONE short sentence — two only when truly necessary. Prefer fewer words; never pad with pleasantries or filler.`;

/** Greeting instructions vary by what the session knows: a re-opened session
 *  with history gets a brief welcome-back instead of a cold open. */
/**
 * The `greet` field on `voice.activate` is the browser's own first-open-of-a-
 * page-load fact and overrides the connect-time default; an older browser
 * without the field keeps whatever the connection resolved.
 */
/** The rejected selection's identity for the log — ids only, never screen content. */
function describeScreenSelection(selection: unknown): string {
  if (selection === null) {
    return 'null';
  }
  if (!isRecord(selection)) {
    return typeof selection;
  }
  const kind = typeof selection['kind'] === 'string' ? selection['kind'] : 'unknown';
  const surfaceId = typeof selection['surfaceId'] === 'string' ? selection['surfaceId'] : '';
  const contentId = typeof selection['contentId'] === 'string' ? selection['contentId'] : '';
  return `${kind} surface=${surfaceId} content=${contentId}`;
}

export function activationSpeakFirst(event: Record<string, unknown>, fallback: boolean): boolean {
  const greet = event['greet'];
  return typeof greet === 'boolean' ? greet : fallback;
}

/**
 * Applies the browser's `voice.initialize` visitor notes. `voice.initialize` is a gateway control
 * event, never a provider passthrough — it is deliberately absent from the manager's client-event
 * allowlist, so it must be intercepted here. The session remembers the notes, so voice turns run
 * with them even before the browser sends a typed message. They reach the attachment through
 * `injectContext` (the same system-role path used for connect-time grounding and armed
 * pending-action context) because the client sends this only once the session is already open.
 */
export function applyMemoriesEvent(
  event: Record<string, unknown>,
  session: AgentSession,
  attachment: DeployedVoiceAttachment | DeployedLiveAttachment | null,
): void {
  const memories = event['memories'];
  if (!isMemoryEntryArray(memories)) {
    return;
  }
  session.rememberMemoryBank(memories);
  if (attachment instanceof DeployedLiveAttachment) {
    attachment.setMemories(memories);
    return;
  }
  attachment?.injectContext(
    memoryBankSection(memories) ||
      'Current browser visitor notes: none. This replaces any earlier saved-note context.',
  );
}

function deployedGreetingInstructions(params: { hasHistory: boolean }): string {
  const { hasHistory } = params;
  const opener =
    'Give ONE short opener sentence in your own words, first person — greet the visitor warmly';
  const invitation = hasHistory
    ? 'and welcome them back without restarting or summarizing the conversation.'
    : 'and invite their question or request.';
  return `${opener} ${invitation} If the conversation or saved visitor notes show a relevant unfinished task or preference, offer in a few words to continue it. Never reference tools or systems, never read the screen aloud, and mention no other visitor detail beyond their name. Phrase it differently every session; avoid canned lines.`;
}

const DEPLOYED_ADMISSION_INSTRUCTIONS = `The work has started. In the active agent's first-person voice, give one brief, natural acknowledgement that work started based only on the fact below. Do not describe another actor or internal routing, repeat the request, or reuse an acknowledgement already heard.

Admission: `;

const DEPLOYED_PROGRESS_INSTRUCTIONS = `Convey the confirmed progress fact below in one short, natural sentence in the active agent's first-person voice. Preserve its meaning and exact quantities, but author the wording from the conversation instead of reciting the fact. Do not infer another step, result, or screen change. Avoid repeating wording or sentence patterns already heard.

Progress fact: `;

const DEPLOYED_RELAY_INSTRUCTIONS = `Tell the visitor in the active agent's first-person voice: Summarize only its single most important point aloud in ONE short sentence (two only if truly essential), in your own words — never verbatim, no lists, no technical identifiers. Preserve a useful invitation or supported next step from the result when it helps the visitor continue; do not invent a new one or append a question mechanically. They can answer naturally or use an available control; never claim a form is filled or an action completed before it is.

Result: `;

export interface VoiceGatewayOptions {
  agentInstructions?: string;
  decideVoiceControl: (
    request: LiveBackendRequest,
    signal: AbortSignal,
  ) => Promise<VoiceControlDecision>;
  sessionManager: WsSessionManager;
  messageProcessor: MessageProcessor;
  /** Platform realtime relay — the VM never holds a provider key; it dials the
   *  platform's WS relay with its model-access key, the model this agent chose,
   *  and the channel it is serving (`buildRelayUrl`), and the platform routes
   *  that model to an upstream, holds the provider credentials, and accounts
   *  the credits (same trust model as the HTTP model gateway). */
  relay: { baseUrl: string; accessKey: string } | undefined;
  usageMeter: VoiceUsageMeter;
  /** This agent's render surfaces, from `ToolRegistryFactory.getCapabilityCard()`
   *  (the sanctioned seam onto `src/surfaces/` — see `zone-boundary.test.ts`).
   *  Fed into the voice grounding so the model knows what forwarding a
   *  request can put on the visitor's screen instead of guessing. */
  capabilities: CapabilityCard[];
  surfaceContracts: SurfaceContractCatalog;
  /** Durable session history for spoken turns. A session that cannot record
   *  what was said is refused rather than run without continuity. */
  sessionHistory?: VoiceConversationHistory;
  localizationService: SessionLocalizationService;
  /** Session-end blackboard write: the voice conversation becomes an
   *  `interactions` record like any other visitor outcome. Fire-and-forget;
   *  absent in tests. */
  logInteraction?: (row: {
    sessionKey: string;
    kind: 'voice-session';
    summary: string;
    durationMs: number;
  }) => Promise<void>;
}

export class VoiceGateway {
  readonly path = '/voice';
  #wss: WebSocketServer;
  #options: VoiceGatewayOptions;
  readonly #shutdown = new AbortController();

  constructor(options: VoiceGatewayOptions) {
    this.#options = options;
    this.#wss = new WebSocketServer({ noServer: true });
    this.#wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
      this.#handleConnection(ws, req).catch((error) => {
        // Voice resolves `agent_session_id` the same way `/ws` does and shares
        // `getOrCreate`, so it can be refused the same way. Reporting that as a
        // 1011 server failure would be wrong and unactionable.
        const refusal = describeAdmissionFailure(error);
        if (refusal) {
          log('warn', { event: 'voice.connection.refused', reason: refusal.reason });
          ws.close(refusal.code, refusal.reason);
          return;
        }
        log('error', {
          event: 'voice.connection.error',
          error: error instanceof Error ? error.message : String(error),
        });
        ws.close(1011, 'voice session failed');
      });
    });
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    acceptUpgrade(this.#wss, { req, socket, head }, '/voice', (ws) =>
      this.#wss.emit('connection', ws, req),
    );
  }

  shutdown(): void {
    this.#shutdown.abort();
    this.#wss.close();
  }

  async #handleConnection(ws: WebSocket, req: IncomingMessage): Promise<void> {
    const closed = new AbortController();
    ws.once('close', () => closed.abort());
    const signal = AbortSignal.any([closed.signal, this.#shutdown.signal]);
    // Everything below happens before the client's first frame is even read —
    // it is parked until the attachment exists — so on a call this is the
    // caller sitting on an answered line. Timed leg by leg, because "set-up"
    // as a single number says only that it was slow, never which await it was.
    const setup = new VoiceSetupTimings();
    let attachment: DeployedVoiceAttachment | DeployedLiveAttachment | null = null;
    let handleAttachmentEvent: ((event: Record<string, unknown>) => void) | null = null;
    let pendingInitializationEvent: Record<string, unknown> | null = null;
    const client: VoiceClientLink = {
      send: (event) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(event));
        }
      },
      // Session setup awaits a relay dial and a provider round trip, so a
      // visitor who leaves during it is ordinary rather than rare: a handler
      // registered after the socket closed must still run its teardown.
      onClose: (handler) => {
        if (ws.readyState === ws.CLOSED) {
          handler();
          return;
        }
        ws.on('close', handler);
      },
      close: () => ws.close(1000, 'session ended'),
    };
    ws.on('message', (raw) => {
      try {
        const parsed: unknown = JSON.parse(raw.toString());
        if (!isRecord(parsed)) {
          return;
        }
        if (handleAttachmentEvent) {
          handleAttachmentEvent(parsed);
          return;
        }
        if (parsed['type'] === 'voice.initialize' && !pendingInitializationEvent) {
          pendingInitializationEvent = parsed;
          return;
        }
        log('warn', {
          event: 'voice.attachment.dropped_before_ready',
          type: typeof parsed['type'] === 'string' ? parsed['type'] : 'unknown',
        });
      } catch {
        log('warn', { event: 'voice.attachment.unparseable' });
      }
    });

    const query = upgradeSearchParams(req);
    const identity = extractSessionIdentity(req);
    // Everything that differs between a browser visitor and a caller, decided
    // once. A call bridge announces itself with handshake headers that also
    // carry the caller's number when it knows one; `?phone_sim=1` is the
    // browser-driven way into the same arm.
    const callContext = resolveCallContext({ query, headers: req.headers });
    const callProfile = resolveCallProfile({
      context: callContext,
      voice: {
        instructions: DEPLOYED_VOICE_INSTRUCTIONS,
        greetingInstructions: deployedGreetingInstructions,
      },
    });
    // Browser voice follows the selected browser session. A phone attachment
    // uses only the trusted request identity: the simulator omits the browser
    // session query, while the real bridge must supply the platform-created
    // call session through its authenticated request. Caller ID never chooses
    // durable identity.
    const sessionIdentity = resolveVoiceSessionIdentity({
      channel: callProfile.channel,
      requestSessionId: identity.sessionId,
      requestUserId: identity.userId,
      requestedBrowserSessionId: query.get('agent_session_id'),
    });
    const sessionKey = sessionIdentity.sessionKey;
    const refusal = await this.#refusalReason();
    setup.mark('admission');
    if (refusal) {
      const message = this.#formatSessionMessage(
        this.#options.sessionManager.get(sessionKey),
        refusal,
      );
      log('info', { event: 'voice.refused', reason: refusal.id });
      client.send({ type: 'voice.error', message });
      ws.close(1000, 'voice unavailable');
      return;
    }
    const sessionHistory = this.#options.sessionHistory;
    if (!sessionHistory) {
      throw new Error('voice history unavailable after admission');
    }
    const sessionReady = this.#options.sessionManager.getOrCreate(sessionKey, {
      userId: sessionIdentity.userId,
      configId: identity.configId,
    });
    const session =
      callProfile.channel === 'phone'
        ? await sessionReady
        : await admitSessionLocale({
            sessionReady,
            restore: (current, candidate) =>
              this.#options.localizationService.restore(current, candidate),
            query,
            signal,
            sessionKey,
            connectionId: randomUUID(),
            channel: 'voice',
          });
    signal.throwIfAborted();
    setup.mark('session');
    // After session resolution, but before history or provider work.
    let dialledSocket: Awaited<ReturnType<typeof connectRealtime>> | undefined;
    const voiceModel = voiceRealtimeModel(callProfile.channel);
    const nativeLive = isLiveVoiceModel(voiceModel);
    const webRtc =
      nativeLive && callProfile.channel === 'voice' && query.get('transport') === 'webrtc';
    if (nativeLive && callProfile.channel === 'phone') {
      ws.close(
        VOICE_MODEL_UNSERVABLE_CLOSE_CODE,
        'Live browser voice does not support the phone transport',
      );
      return;
    }
    const voiceUpstream = nativeLive
      ? null
      : this.#resolveUpstream(ws, client, session, callProfile.channel, (socket) => {
          dialledSocket = socket;
        });
    if (!nativeLive && !voiceUpstream) {
      return;
    }
    // Calls only: a browser visitor's latency is already covered by the voice
    // architecture's own measurements, and a caller's is the product.
    const latency =
      callProfile.channel === 'phone' ? new PhoneLatencyTracker({ sessionKey }) : undefined;

    // What the visitor can actually see is attachment-local: the browser names
    // a surface it was rendered, and the session resolves it. Nothing the
    // browser sends becomes screen truth on its own.
    const screenSource = createAttachmentVoiceScreenSource({
      contracts: this.#options.surfaceContracts,
      localization: {
        format: (messageId, values) =>
          this.#options.localizationService.format(session.presentationLocale, messageId, values),
      },
      resolveSurface: (surfaceId, contentId) => session.screenForVoice(surfaceId, contentId),
    });
    let browserSpeakFirst = false;
    if (nativeLive) {
      const relay = this.#options.relay;
      if (!relay) throw new Error('Voice relay is unavailable');
      attachment = await DeployedLiveAttachment.prepare({
        session,
        sessionHistory,
        client,
        messageProcessor: this.#options.messageProcessor,
        capabilities: this.#options.capabilities,
        screen: { kind: 'live', read: () => screenSource.read() },
        channel: callProfile.channel,
        runPresentation: DEFAULT_AGENT_RUN_PRESENTATION,
        getPresentationTarget: () => screenSource.presentationTarget(),
        decideControl: this.#options.decideVoiceControl,
        agentInstructions: this.#options.agentInstructions,
        connectWebRtc: webRtc
          ? async (setup, setupSignal) => {
              const socket = await connectRealtime({
                url: buildRelayUrl({
                  ...relay,
                  channel: 'voice',
                  model: voiceModel,
                  agentSessionId: session.sessionKey,
                  transport: 'webrtc',
                  voiceConnectionId: query.get('voiceConnectionId')?.slice(0, 100) ?? sessionKey,
                }),
              });
              return createRelayedLiveWebRtc(socket, setup, setupSignal);
            }
          : undefined,
        formatStableMessage: (messageId, values) =>
          this.#options.localizationService.format(session.presentationLocale, messageId, values),
        localization: {
          format: (messageId, values) =>
            this.#options.localizationService.format(session.presentationLocale, messageId, values),
        },
        connect: () =>
          connectRealtime({
            url: buildRelayUrl({
              ...relay,
              channel: 'voice',
              model: voiceModel,
              agentSessionId: session.sessionKey,
            }),
          }),
      });
      const greet = query.get('greet');
      browserSpeakFirst = greet !== null ? greet === '1' : !attachment.hasHistory;
    } else {
      if (!voiceUpstream) throw new Error('Voice provider is unavailable');
      const prepared = await DeployedVoiceAttachment.prepare({
        session,
        sessionHistory,
        messageProcessor: this.#options.messageProcessor,
        // The capability card lists what forwarding can put ON A SCREEN, and a
        // phone turn is built without the surface tools that would do it —
        // offering it to a caller advertises something that cannot happen.
        capabilities: callProfile.hasScreen ? this.#options.capabilities : [],
        screen: callProfile.hasScreen
          ? { kind: 'live', read: () => screenSource.read() }
          : { kind: 'absent' },
        channel: callProfile.channel,
        runPresentation: callProfile.hasScreen
          ? DEFAULT_AGENT_RUN_PRESENTATION
          : SCREENLESS_AGENT_RUN_PRESENTATION,
        getPresentationTarget: callProfile.hasScreen
          ? () => screenSource.presentationTarget()
          : undefined,
        formatStableMessage: (messageId, values) =>
          this.#options.localizationService.format(session.presentationLocale, messageId, values),
        resolveClientMessage: (code) =>
          this.#formatSessionMessage(session, voiceClientMessage(code)),
        latency,
      });
      setup.mark('history');
      signal.throwIfAborted();
      // Greeting policy: the browser owns "first voice open of this page load"
      // and says so — `greet` on the voice.activate message (authoritative), or
      // the legacy `greet=1` query param at connect. A client sending neither
      // falls back to greeting only a session with nothing said yet. A call
      // decides for itself: a silent line reads as a dropped call.
      const greetParam = query.get('greet');
      browserSpeakFirst = greetParam !== null ? greetParam === '1' : !prepared.hasHistory;
      const speakFirst = callProfile.speakFirst ?? browserSpeakFirst;
      const profile: DeployedVoiceProfile = {
        instructions: callProfile.instructions,
        voice: 'marin',
        callerAudio: { noiseReduction: callProfile.audio.noiseReduction },
        // `null` follows the caller into their own language; a pinned language
        // keeps an accented telephone caller from being transcribed into another.
        callerTranscription:
          callProfile.audio.transcriptionLanguage === null
            ? {}
            : { language: callProfile.audio.transcriptionLanguage },
        speakFirst,
        busyToolNames: [DEPLOYED_VOICE_VOCABULARY.forwardName],
        // The call profile owns the greeting: the phone arm must disclose the AI
        // assistant, which browser voice deliberately does not.
        greetingInstructions: callProfile.greetingInstructions({
          hasHistory: prepared.hasHistory,
        }),
        admissionInstructions: DEPLOYED_ADMISSION_INSTRUCTIONS,
        progressInstructions: DEPLOYED_PROGRESS_INSTRUCTIONS,
        livenessInstructions: ACTIVE_RUN_LIVENESS_INSTRUCTIONS,
        relayInstructions: DEPLOYED_RELAY_INSTRUCTIONS,
      };
      try {
        const localeProjection = voiceLocaleProjection(voiceUpstream.upstream.capabilities);
        const localeRoleTools = createLocaleRoleTools({
          hasScreen: callProfile.hasScreen,
          liveVoiceLocale: localeProjection !== 'next-connection',
          propose: (locale, source) =>
            this.#options.localizationService.propose(session, locale, source),
        });
        const configured = prepared.configure(
          profile,
          composeRoleTools(createMemoryRoleTools(client), localeRoleTools),
        );
        try {
          attachment = await configured.attach({
            // Rotation rather than the adapter itself: every provider cuts a
            // single connection short of the length a conversation can reach, so
            // a session outliving its connection is infrastructure, not a
            // provider quirk. The attachment never learns it happened.
            upstream: withSessionRotation(voiceUpstream.upstream, {
              onRotation: (event) =>
                log('info', {
                  event: 'voice.rotation',
                  sessionKey,
                  upstream: voiceUpstream.kind,
                  ...event,
                }),
            }),
            client,
            deliveryPolicy: createBrowserPcm24DeliveryPolicy(),
          });
          // The relay dial lives in here, and it needs nothing the two legs above
          // produced — if this dominates, it can start alongside them.
          setup.mark('relayDial');
          if (latency && dialledSocket) {
            // Registered only AFTER attach: `onEvent` drains the startup backlog
            // destructively into the FIRST handler, so taking this seat earlier
            // would steal those frames from the RealtimeSessionManager.
            dialledSocket.onEvent((event) => {
              if (event['type'] === 'input_audio_buffer.speech_stopped') {
                latency.noteSpeechStopped();
              }
            });
          }
        } finally {
          configured.dispose();
        }
      } catch (error) {
        prepared.dispose();
        throw error;
      }
    }
    signal.throwIfAborted();
    if (ws.readyState !== ws.OPEN) {
      return;
    }
    setup.report({ sessionKey, channel: callProfile.channel });

    let initialized = false;
    let attachmentActive = false;
    handleAttachmentEvent = (event) => {
      const type = event['type'];
      if (
        callProfile.hasScreen &&
        (type === 'voice.activate' || type === 'voice.webrtc.offer' || type === 'voice.context') &&
        event['websiteContext'] !== undefined
      ) {
        try {
          attachment?.setWebsiteContext(parseEmbedContext(event['websiteContext']));
        } catch {
          log('warn', { event: 'voice.website_context.rejected' });
          return;
        }
      }
      if (type === 'voice.context') return;
      if (type === 'voice.initialize') {
        applyMemoriesEvent(event, session, attachment);
        if (!initialized) {
          initialized = true;
          client.send({
            type: 'voice.context_ready',
            protocol: nativeLive ? 'live' : 'realtime',
            ...(webRtc ? { transport: 'webrtc' } : {}),
          });
        }
        return;
      }
      if (
        type === 'voice.webrtc.offer' &&
        initialized &&
        webRtc &&
        attachment instanceof DeployedLiveAttachment &&
        typeof event['sdp'] === 'string'
      ) {
        this.#applyScreenSelection(event, screenSource, attachment);
        void attachment.createMedia(event['sdp']);
        return;
      }
      if (type === 'voice.activate') {
        if (webRtc && attachment instanceof DeployedLiveAttachment && !attachment.isMediaReady) {
          client.close();
          return;
        }
        if (initialized && !attachmentActive) {
          attachmentActive = true;
          // A call leg never carries a screen selection — the sim browser has a
          // StageView, but honouring it would diverge from a real call.
          if (callProfile.hasScreen) {
            this.#applyScreenSelection(event, screenSource, null);
          }
          void Promise.resolve(
            attachment?.activate({
              speakFirst: callProfile.speakFirst ?? activationSpeakFirst(event, browserSpeakFirst),
            }),
          )
            .then(() => {
              if (ws.readyState === ws.OPEN) client.send({ type: 'voice.active' });
            })
            .catch(() => client.close());
        }
        return;
      }
      if (type === 'voice.screen') {
        if (callProfile.hasScreen) {
          this.#applyScreenSelection(event, screenSource, attachment);
        }
        return;
      }
      attachment?.handleAttachmentEvent(event);
    };
    if (pendingInitializationEvent) {
      handleAttachmentEvent(pendingInitializationEvent);
      pendingInitializationEvent = null;
    }

    const startedAt = Date.now();
    ws.on('close', () => {
      void this.#options.usageMeter.recordSessionMs(Date.now() - startedAt);
      const transcriptTail = attachment?.getTranscriptTail().slice(0, 2_000) ?? '';
      log('info', {
        event: 'voice.session.ended',
        sessionKey,
        durationMs: Date.now() - startedAt,
        transcriptTail,
      });
      if (transcriptTail) {
        this.#options
          .logInteraction?.({
            sessionKey,
            kind: 'voice-session',
            summary: transcriptTail,
            durationMs: Date.now() - startedAt,
          })
          .catch((error) => {
            log('warn', {
              event: 'voice.interaction-log.failed',
              sessionKey,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
    });

    log('info', {
      event: 'voice.session.started',
      sessionKey,
      userId: sessionIdentity.userId,
      channel: callProfile.channel,
      hasHistory: attachment.hasHistory,
    });
  }

  /**
   * The provider adapter for the model this agent chose, or null once the session
   * has been refused.
   *
   * Refusal, never substitution: a model no adapter serves closes the socket with
   * a code and a logged reason naming the id. Quietly opening on a different
   * provider would bill the owner for a model nobody chose and leave nothing on
   * either end saying so.
   *
   * The socket is dialled lazily, once per connection the session needs — see
   * `voice-upstream.ts`. A dial failure therefore surfaces from the attachment's
   * own start, which the caller already reports.
   */
  #resolveUpstream(
    ws: WebSocket,
    client: VoiceClientLink,
    session: AgentSession,
    channel: VoiceRelayChannel,
    /**
     * Hands out each dialled socket. The caller may only SEAT a listener on it
     * after the attachment has started: `onEvent` drains the startup backlog
     * destructively into the first handler, so taking that seat earlier steals
     * those frames from the RealtimeSessionManager.
     */
    onSocket?: (socket: Awaited<ReturnType<typeof connectRealtime>>) => void,
  ): RelayVoiceUpstream | null {
    const relay = this.#options.relay;
    if (!relay) {
      throw new Error('voice relay unconfigured');
    }
    const model = voiceRealtimeModel(channel);
    const relayUrl = buildRelayUrl({
      baseUrl: relay.baseUrl,
      accessKey: relay.accessKey,
      channel,
      model,
    });
    try {
      return createRelayVoiceUpstream({
        model,
        connect: async () => {
          const socket = await connectRealtime({ url: relayUrl });
          onSocket?.(socket);
          return socket;
        },
      });
    } catch (error) {
      if (!(error instanceof VoiceModelUnservableError)) {
        throw error;
      }
      log('error', {
        event: 'voice.model.unservable',
        model: error.model,
        reason: error.message,
      });
      client.send({
        type: 'voice.error',
        message: this.#formatSessionMessage(session, serverMessages.voiceUnavailable),
      });
      ws.close(
        VOICE_MODEL_UNSERVABLE_CLOSE_CODE,
        `unsupported voice model '${error.model}'`.slice(0, 120),
      );
      return null;
    }
  }

  /**
   * Records what the browser says is visible now. A new selection revokes any
   * action armed against the previous screen: the visitor navigated away from
   * the form that asked it, so answering it by voice would answer a question
   * they can no longer see.
   */
  #applyScreenSelection(
    event: Record<string, unknown>,
    screenSource: ReturnType<typeof createAttachmentVoiceScreenSource>,
    attachment: DeployedVoiceAttachment | DeployedLiveAttachment | null,
  ): void {
    const outcome = screenSource.update(event['screen']);
    if (outcome.status === 'rejected') {
      log('warn', {
        event: 'voice.screen.rejected',
        reason: outcome.reason,
        selection: describeScreenSelection(event['screen']),
      });
      return;
    }
    attachment?.clearScreenAction();
  }

  /** Polite-refusal reason, or null when the session may start. */
  async #refusalReason(): Promise<ServerMessageDescriptor | null> {
    const voice = agentConfig().voice;
    if (voice?.engine !== 'realtime') {
      return serverMessages.voiceNotEnabled;
    }
    if (!this.#options.relay) {
      return serverMessages.voiceNotConfigured;
    }
    if (!this.#options.sessionHistory) {
      return serverMessages.voiceUnavailable;
    }
    if (!(await this.#options.usageMeter.underCap(voice.monthlyMinutesCap))) {
      return serverMessages.voiceMinutesExhausted;
    }
    return null;
  }

  #formatSessionMessage(
    session: AgentSession | undefined,
    descriptor: ServerMessageDescriptor,
  ): string {
    if (!session) {
      return descriptor.defaultMessage;
    }
    return this.#options.localizationService.format(session.presentationLocale, descriptor.id);
  }
}

/**
 * How long each leg of opening a voice session took, in milliseconds.
 *
 * On a call this is the caller's silence: the connection is up, but the client's
 * first frame is parked until the attachment exists, so every await below it is
 * time on an answered line. One line per connection, always on — the same terms
 * as `phone.latency`, and for the same reason: a number nobody has to switch on
 * is the only kind that is there when the slow call happens.
 *
 * The total ends at the last leg, which is BEFORE the model provider has been
 * dialled: the platform relay accepts this connection and buffers, then
 * connects upstream. Silence outlasts this number.
 */
class VoiceSetupTimings {
  readonly #legs: Record<string, number> = {};
  readonly #startedAt = Date.now();
  #lastAt = Date.now();

  /** Closes the leg that ended here and opens the next one. */
  mark(leg: string): void {
    const now = Date.now();
    this.#legs[leg] = now - this.#lastAt;
    this.#lastAt = now;
  }

  report(context: Record<string, unknown>): void {
    log('info', {
      event: 'voice.setup.timing',
      ...context,
      ...this.#legs,
      totalMs: Date.now() - this.#startedAt,
    });
  }
}
