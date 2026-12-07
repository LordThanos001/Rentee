import { randomUUID } from 'node:crypto';
import type { RealtimeSocket } from './openai-realtime-socket.ts';
import { isRecord } from './util/type-guards.ts';
import { isRetryableVoiceClose } from './live-connection-recovery.ts';

export const LIVE_MODEL = 'gpt-live-1';

export interface LiveTranscriptFragment {
  sessionId: string;
  eventId: string;
  speaker: 'user' | 'assistant';
  delta: string;
  startMs: number;
  endMs: number;
}

export interface LiveDelegation {
  id: string;
  offsetMs: number;
}

export interface LiveUsage {
  sessionId: string;
  seconds: number;
  final: boolean;
}

export interface LiveControlEvents {
  transcript(fragment: LiveTranscriptFragment): void;
  delegation(delegation: LiveDelegation): void;
  usage(usage: LiveUsage): void;
  closed(finalized: boolean, retryable: boolean): void;
  error(message: string): void;
}

export interface LiveSessionEvents extends LiveControlEvents {
  audio(delta: string): void;
}

/** Semantic control shared by primary WebSocket and WebRTC sideband sessions. */
export interface LiveSessionControl {
  readonly sessionId: string;
  readonly isClosing: boolean;
  setMuted(muted: boolean): void;
  append(
    channel: 'thinking' | 'commentary' | 'instructions',
    content: string,
    delegationId: string | null,
  ): Promise<void>;
  close(): Promise<boolean>;
}

export interface LiveStartupMessage {
  role: 'user' | 'assistant' | 'developer';
  content: string;
}

interface PendingCommand {
  expected: string;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Native Live lifecycle. No response identities, transcript finality, or speech completion. */
class LiveControlSession implements LiveSessionControl {
  readonly #socket: RealtimeSocket;
  readonly #events: LiveControlEvents;
  readonly #audio: ((delta: string) => void) | undefined;
  #expectedSessionId: string | undefined;
  #ready: Promise<void> | undefined;
  readonly #deadlineMs: number;
  #state: 'new' | 'starting' | 'active' | 'closing' | 'closed' = 'new';
  #sessionId = '';
  #pending = new Map<string, PendingCommand>();
  #delegations = new Set<string>();
  #transcripts = new Set<string>();
  #closeTimer: ReturnType<typeof setTimeout> | null = null;
  #renewalTimer: ReturnType<typeof setTimeout> | undefined;
  #renewing = false;
  #resolveClose: (finalized: boolean) => void = () => {};
  readonly #closed: Promise<boolean>;
  #seconds = 0;

  constructor(
    socket: RealtimeSocket,
    events: LiveControlEvents,
    deadlineMs: number,
    audio?: (delta: string) => void,
  ) {
    this.#audio = audio;
    this.#socket = socket;
    this.#events = events;
    this.#deadlineMs = deadlineMs;
    this.#closed = new Promise((resolve) => {
      this.#resolveClose = resolve;
    });
    socket.onEvent((event) => this.#receive(event));
    socket.onClose((code) =>
      this.#finish(false, this.#state !== 'closing' && isRetryableVoiceClose(code)),
    );
    socket.onError?.(() => this.#finish(false, this.#state !== 'closing'));
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  get isReady(): boolean {
    return this.#state === 'active';
  }

  get isClosing(): boolean {
    return this.#state === 'closing' || this.#state === 'closed';
  }

  protected async startPrimary(
    instructions: string,
    input: readonly LiveStartupMessage[],
  ): Promise<void> {
    if (this.#state !== 'new') {
      throw new Error('Live session was already started');
    }
    this.#state = 'starting';
    await this.#command('session.start', 'session.started', {
      session: {
        model: LIVE_MODEL,
        instructions,
        input: input.map((message) => ({
          type: 'message',
          role: message.role,
          content: [
            {
              type: message.role === 'assistant' ? 'output_text' : 'input_text',
              text: message.content,
            },
          ],
        })),
        audio: { format: { type: 'audio/pcm', rate: 24_000 }, output: { voice: 'marin' } },
        delegation: { type: 'client' },
        store: false,
      },
    });
  }

  protected attach(sessionId: string): Promise<void> {
    if (this.#ready) return this.#ready;
    this.#expectedSessionId = sessionId;
    this.#state = 'starting';
    this.#ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete('sideband-ready');
        reject(new Error('Live sideband readiness was not acknowledged'));
        this.#fail('Voice control could not connect. Please reconnect.');
      }, this.#deadlineMs);
      this.#pending.set('sideband-ready', { expected: 'session.started', resolve, reject, timer });
    });
    return this.#ready;
  }

  protected sendPrimaryAudio(audio: string): void {
    if (this.#state === 'active') {
      this.#socket.send({ type: 'session.input_audio.append', audio });
    }
  }

  setMuted(muted: boolean): void {
    if (this.#state === 'active') {
      this.#socket.send({
        type: muted ? 'session.input_audio.mute' : 'session.input_audio.unmute',
      });
    }
  }

  /** Appends facts without treating the injection acknowledgment as delivery evidence. */
  async append(
    channel: 'thinking' | 'commentary' | 'instructions',
    content: string,
    delegationId: string | null,
  ): Promise<void> {
    if (this.#state !== 'active') {
      throw new Error('Live session is not active');
    }
    if (delegationId !== null && !this.#delegations.has(delegationId)) {
      throw new Error('Unknown Live delegation');
    }
    for (const chunk of liveContextChunks(content)) {
      await this.#command(`session.${channel}.append`, `session.${channel}.appended`, {
        content: chunk,
        delegation_id: delegationId,
      });
    }
  }

  close(): Promise<boolean> {
    if (this.#state === 'closed' || this.#state === 'closing') {
      return this.#closed;
    }
    if (this.#state !== 'active') {
      this.#finish(false);
      return this.#closed;
    }
    this.#state = 'closing';
    clearTimeout(this.#renewalTimer);
    this.#rejectCommands('Live session is closing');
    this.#closeTimer = setTimeout(() => this.#finish(false), this.#deadlineMs);
    this.#socket.send({ type: 'session.close' });
    return this.#closed;
  }

  #command(type: string, expected: string, fields: Record<string, unknown>): Promise<void> {
    if (this.#state !== 'starting' && this.#state !== 'active') {
      return Promise.reject(new Error('Live session is not active'));
    }
    if (this.#pending.size >= 64) {
      this.#fail('Voice context updates could not keep up. Please reconnect.');
      return Promise.reject(new Error('Too many pending Live commands'));
    }
    const eventId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(eventId);
        reject(new Error(`${type} was not acknowledged`));
        this.#fail('Voice context could not be synchronized. Please reconnect.');
      }, this.#deadlineMs);
      this.#pending.set(eventId, { expected, resolve, reject, timer });
      try {
        this.#socket.send({ type, event_id: eventId, ...fields });
      } catch {
        this.#finish(false, true);
      }
    });
  }

  #receive(event: Record<string, unknown>): void {
    if (this.#state === 'closed') {
      return;
    }
    const type = event['type'];
    if (type === 'session.started' && this.#state === 'starting') {
      const session = event['session'];
      if (
        !isRecord(session) ||
        typeof session['id'] !== 'string' ||
        (this.#expectedSessionId && session['id'] !== this.#expectedSessionId)
      ) {
        this.#fail('Voice session returned an invalid configuration.');
        return;
      }
      this.#sessionId = session['id'];
      this.#state = 'active';
      const expiresAt = session['expires_at'];
      const remaining = nonnegative(expiresAt) ? expiresAt * 1_000 - Date.now() - 15_000 : Infinity;
      this.#renewalTimer = setTimeout(
        () => {
          this.#renewing = true;
          void this.close();
        },
        Math.max(0, Math.min(24 * 60_000, remaining)),
      );
      for (const [id, command] of this.#pending) {
        if (command.expected === type) {
          this.#ack(id);
        }
      }
      return;
    }
    if (type === 'error') {
      const error = event['error'];
      if (isRecord(error) && error['type'] === 'server_error') {
        this.#finish(false, true);
        return;
      }
      this.#fail('The voice service rejected a session command.');
      return;
    }
    if (type === 'session.closed') {
      const valid = this.#readUsage(event, true);
      if (event['reason'] === 'content') this.#renewing = false;
      this.#finish(valid, event['reason'] === 'expired' || event['reason'] === 'connection_lost');
      return;
    }
    if (type === 'session.usage.updated') {
      this.#readUsage(event, false);
      return;
    }
    if (
      (this.#state === 'active' || this.#state === 'closing') &&
      (type === 'session.input_transcript.delta' || type === 'session.output_transcript.delta')
    ) {
      this.#readTranscript(event, type === 'session.input_transcript.delta' ? 'user' : 'assistant');
      return;
    }
    if (this.#state !== 'active') {
      return;
    }
    const clientEventId = event['client_event_id'];
    if (typeof clientEventId === 'string' && this.#pending.get(clientEventId)?.expected === type) {
      this.#ack(clientEventId);
      return;
    }
    if (type === 'session.output_audio.delta' && typeof event['delta'] === 'string') {
      this.#audio?.(event['delta']);
    } else if (type === 'session.delegation.created') {
      const delegation = event['delegation'];
      if (
        !isRecord(delegation) ||
        delegation['target'] !== 'client' ||
        typeof delegation['id'] !== 'string' ||
        !nonnegative(event['offset_ms'])
      ) {
        this.#fail('Voice returned an invalid delegation.');
        return;
      }
      const id = delegation['id'];
      if (!this.#delegations.has(id)) {
        this.#delegations.add(id);
        this.#events.delegation({ id, offsetMs: event['offset_ms'] });
      }
    }
  }

  #readTranscript(
    event: Record<string, unknown>,
    speaker: LiveTranscriptFragment['speaker'],
  ): void {
    const eventId = event['event_id'];
    const delta = event['delta'];
    const startMs = event['start_ms'];
    const endMs = event['end_ms'];
    if (
      typeof eventId !== 'string' ||
      typeof delta !== 'string' ||
      !nonnegative(startMs) ||
      !nonnegative(endMs) ||
      endMs < startMs
    ) {
      this.#fail('Voice returned an invalid transcript.');
      return;
    }
    if (this.#transcripts.has(eventId)) {
      return;
    }
    if (this.#transcripts.size >= 100_000) {
      this.#fail('Voice session reached its transcript limit. Please reconnect.');
      return;
    }
    this.#transcripts.add(eventId);
    this.#events.transcript({
      sessionId: this.#sessionId,
      eventId,
      speaker,
      delta,
      startMs,
      endMs,
    });
  }

  #readUsage(event: Record<string, unknown>, final: boolean): boolean {
    const usage = event['usage'];
    if (!isRecord(usage) || !nonnegative(usage['seconds']) || !this.#sessionId) {
      return false;
    }
    const seconds = usage['seconds'];
    if (seconds < this.#seconds) {
      return false;
    }
    this.#seconds = seconds;
    this.#events.usage({ sessionId: this.#sessionId, seconds, final });
    return true;
  }

  #ack(id: string): void {
    const command = this.#pending.get(id);
    if (!command) {
      return;
    }
    clearTimeout(command.timer);
    this.#pending.delete(id);
    command.resolve();
  }

  #rejectCommands(message: string): void {
    for (const command of this.#pending.values()) {
      clearTimeout(command.timer);
      command.reject(new Error(message));
    }
    this.#pending.clear();
  }

  #fail(message: string): void {
    if (this.#state === 'closed') {
      return;
    }
    this.#renewing = false;
    clearTimeout(this.#renewalTimer);
    this.#events.error(message);
    this.#rejectCommands(message);
    void this.close();
  }

  #finish(finalized: boolean, retryable = false): void {
    if (this.#state === 'closed') {
      return;
    }
    this.#state = 'closed';
    clearTimeout(this.#renewalTimer);
    if (this.#closeTimer) {
      clearTimeout(this.#closeTimer);
    }
    this.#rejectCommands('Live connection closed');
    this.#socket.close();
    this.#resolveClose(finalized);
    this.#events.closed(finalized, retryable || this.#renewing);
  }
}

/** Primary WebSocket audio transport retained for existing clients. */
export class OpenAiLiveSession extends LiveControlSession {
  constructor(socket: RealtimeSocket, events: LiveSessionEvents, deadlineMs = 15_000) {
    super(socket, events, deadlineMs, events.audio);
  }

  start(instructions: string, input: readonly LiveStartupMessage[]): Promise<void> {
    return this.startPrimary(instructions, input);
  }

  sendAudio(audio: string): void {
    this.sendPrimaryAudio(audio);
  }
}

/** Attaches to an already-created WebRTC session; never sends session.start or PCM. */
export class OpenAiLiveSideband extends LiveControlSession {
  readonly ready: Promise<void>;

  constructor(
    socket: RealtimeSocket,
    sessionId: string,
    events: LiveControlEvents,
    deadlineMs = 15_000,
  ) {
    super(socket, events, deadlineMs);
    this.ready = this.attach(sessionId);
  }
}

function nonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** UTF-8 bytes conservatively bound tokens, including languages that tokenize densely. */
export function liveContextChunks(content: string): string[] {
  const chunks: string[] = [];
  let chunk = '';
  let bytes = 0;
  for (const character of content) {
    const size = Buffer.byteLength(character);
    if (bytes + size > 480) {
      chunks.push(chunk);
      chunk = '';
      bytes = 0;
    }
    chunk += character;
    bytes += size;
  }
  if (chunk) {
    chunks.push(chunk);
  }
  return chunks;
}
