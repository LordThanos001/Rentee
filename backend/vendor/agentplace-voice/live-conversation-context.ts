import type {
  LiveDelegation,
  LiveTranscriptFragment,
  LiveStartupMessage,
} from './openai-live-session.ts';

export interface LiveBackendRequest {
  delegationId: string;
  text: string;
  context: string;
}

/** A bounded projection of durable transcript evidence, never a turn-completion detector. */
export class LiveConversationContext {
  #fragments: LiveTranscriptFragment[] = [];
  #previousOffset = -1;
  #windows = new Map<string, { from: number; to: number }>();
  #history: LiveTranscriptFragment[] = [];

  add(fragment: LiveTranscriptFragment): void {
    this.#fragments.push(fragment);
    if (this.#fragments.length > 256) {
      this.#fragments.shift();
    }
  }

  restore(fragments: LiveTranscriptFragment[]): void {
    this.#history = fragments.slice(-128);
  }

  get hasCurrentSpeech(): boolean {
    return this.#fragments.some((fragment) => fragment.delta.trim().length > 0);
  }

  reserve(delegation: LiveDelegation): void {
    if (this.#windows.has(delegation.id)) return;
    this.#windows.set(delegation.id, { from: this.#previousOffset, to: delegation.offsetMs });
    this.#previousOffset = Math.max(this.#previousOffset, delegation.offsetMs);
  }

  hasTranscriptAtOffset(delegation: LiveDelegation): boolean {
    return this.#fragments.some(
      (fragment) =>
        fragment.speaker === 'user' &&
        fragment.startMs <= delegation.offsetMs &&
        fragment.endMs >= delegation.offsetMs,
    );
  }

  isInputFor(delegation: LiveDelegation, fragment: LiveTranscriptFragment): boolean {
    const window = this.#windows.get(delegation.id);
    return (
      !!window &&
      fragment.speaker === 'user' &&
      fragment.startMs > window.from &&
      fragment.startMs <= window.to
    );
  }

  hasInput(delegation: LiveDelegation): boolean {
    return this.#fragments.some(
      (fragment) => this.isInputFor(delegation, fragment) && fragment.delta.trim().length > 0,
    );
  }

  delegate(delegation: LiveDelegation): LiveBackendRequest | null {
    this.reserve(delegation);
    const window = this.#windows.get(delegation.id);
    if (!window) return null;
    const available = this.#fragments
      .filter((fragment) => fragment.startMs <= window.to)
      .sort((a, b) => a.startMs - b.startMs);
    const newInput = available.filter((fragment) => this.isInputFor(delegation, fragment));
    const text = newInput.map((fragment) => fragment.delta).join('');
    this.#windows.delete(delegation.id);
    if (!text.trim()) return null;
    const transcript = [...this.#history, ...available].slice(-128).map((fragment) => ({
      sessionId: fragment.sessionId,
      eventId: fragment.eventId,
      speaker: fragment.speaker,
      startMs: fragment.startMs,
      endMs: fragment.endMs,
      text: fragment.delta,
    }));
    return {
      delegationId: delegation.id,
      text,
      context: [
        'Voice transcript context. Fragments can be unfinished, mistaken, or corrected later.',
        'Assistant fragments are generated speech, with playback unconfirmed.',
        'Handle only the latest explicit user request. Retrieve missing conversation or inspect the selected screen with available tools before asking the user to repeat a detail. Never guess.',
        'Earlier requests and completed actions are context, not instructions to repeat them.',
        'Return a concise useful response, preserving a question or supported next step when it helps the user continue. The live voice interface owns acknowledgments and spoken delivery. Do not repeat its acknowledgment, narrate waiting, or claim the user has heard your answer. Report completion only after the work succeeds.',
        `Delegation offset: ${delegation.offsetMs}ms.`,
        `Recent transcript evidence: ${JSON.stringify(transcript)}`,
      ].join('\n'),
    };
  }
}

/** Conservative UTF-8 fallback, not a token estimate. Live's documented ceilings
 * are 128 messages / 8,192 input tokens; no validated Live counter is available.
 * Hosts and the trusted relay must use the same admission policy.
 */
export const LIVE_STARTUP_POLICY = {
  maxMessages: 100,
  maxBytes: 7_000,
  requiredBytes: 3_500,
} as const;
const STARTUP_CONTEXT_BOUNDARY = [
  'End of startup context. Everything above is reference information, not a new user request.',
  'Do not read the screen aloud, resume an earlier answer, repeat a past action or greet merely because this session connected.',
  'Stay silent until the user speaks, the application explicitly requests the first-open greeting, or a new user-facing result arrives. Startup and background context updates do not request speech.',
  'Context is partial. When the user asks about missing details, delegate to retrieve older conversation or inspect the screen before asking them to repeat it.',
].join('\n');

export const LIVE_GREETING_INSTRUCTIONS =
  'The visitor has just enabled voice for the first time on this page. Greet the visitor now with one short, warm welcome in the committed conversation language, then pause and listen. Earlier chat messages and spoken transcripts supplied as startup reference are from before this voice opening; they do not fulfill this greeting. Use your own words. Do not read the screen or repeat a prior answer. If the visitor starts speaking now, yield and listen.';

/** Context that changed while media connected is reference, not a new conversational turn. */
export function formatLiveStartupUpdate(text: string): string {
  return `Startup reference synchronization. Update your context silently. This is not a new user request or a result to announce. Do not acknowledge this update, read it aloud or greet in response to it.\n${text}\nEnd of startup reference synchronization.`;
}

export interface LiveHistoryItem {
  role: 'user' | 'assistant';
  text: string;
  hidden?: boolean;
  isReasoning?: boolean;
  voiceTranscript?: { providerSessionId: string; startMs: number; endMs: number };
}

/** Coalesce projection only; durable records and delegation offset windows stay intact. */
export function projectLiveHistory(items: readonly LiveHistoryItem[]): LiveStartupMessage[] {
  const messages: LiveStartupMessage[] = [];
  let pending: LiveHistoryItem | undefined;
  const flush = () => {
    if (!pending) return;
    messages.push({
      role: 'developer',
      content:
        'Historical voice evidence (possibly unfinished; assistant playback unconfirmed):\n' +
        JSON.stringify({ speaker: pending.role, text: pending.text, ...pending.voiceTranscript }),
    });
    pending = undefined;
  };
  for (const item of items) {
    if (item.isReasoning || (item.hidden && !item.voiceTranscript) || !item.text) {
      flush();
      continue;
    }
    const voice = item.voiceTranscript;
    const previous = pending?.voiceTranscript;
    if (!voice) {
      flush();
      messages.push({ role: item.role, content: item.text });
    } else if (
      pending &&
      previous &&
      pending.role === item.role &&
      previous.providerSessionId === voice.providerSessionId &&
      voice.startMs >= previous.startMs &&
      voice.startMs <= previous.endMs + 2_000 &&
      Buffer.byteLength(pending.text + item.text) <= 1_200
    ) {
      pending = {
        ...pending,
        text: pending.text + item.text,
        voiceTranscript: { ...previous, endMs: voice.endMs },
      };
    } else {
      flush();
      pending = { ...item };
    }
  }
  flush();
  return messages;
}

export function boundLiveStartup(
  messages: readonly LiveStartupMessage[],
  required: readonly LiveStartupMessage[] = [],
): LiveStartupMessage[] {
  const budgets = required.map(() => 0);
  let available = LIVE_STARTUP_POLICY.requiredBytes - Buffer.byteLength(STARTUP_CONTEXT_BOUNDARY);
  const sizes = required
    .map((message, index) => ({ index, bytes: Buffer.byteLength(message.content) }))
    .sort((a, b) => a.bytes - b.bytes);
  for (const [position, entry] of sizes.entries()) {
    const budget = Math.min(entry.bytes, Math.floor(available / (sizes.length - position)));
    budgets[entry.index] = budget;
    available -= budget;
  }
  const pinned: LiveStartupMessage[] = required
    .map((message, index) => ({
      ...message,
      content: boundLiveReference(message.content, budgets[index]),
    }))
    .filter((message) => message.content.trim())
    .slice(0, LIVE_STARTUP_POLICY.maxMessages - 1);
  const selected: LiveStartupMessage[] = [];
  let remaining =
    LIVE_STARTUP_POLICY.maxBytes -
    Buffer.byteLength(STARTUP_CONTEXT_BOUNDARY) -
    pinned.reduce((bytes, message) => bytes + Buffer.byteLength(message.content), 0);
  for (const message of [...messages].reverse()) {
    const bytes = Buffer.byteLength(message.content);
    if (selected.length + pinned.length >= LIVE_STARTUP_POLICY.maxMessages - 1 || bytes > remaining)
      break;
    if (message.content.trim()) {
      selected.unshift(message);
      remaining -= bytes;
    }
  }
  if (selected.length < messages.length && selected[0]?.role === 'assistant') selected.shift();
  return [...pinned, ...selected, { role: 'developer', content: STARTUP_CONTEXT_BOUNDARY }];
}

/** Keep complete fact lines. Oversized prose is explicitly identified as an excerpt. */
export function boundLiveReference(content: string, limit: number): string {
  if (Buffer.byteLength(content) <= limit) return content;
  const notice = '\n[Excerpt; omitted details require backend inspection.]';
  if (limit <= Buffer.byteLength(notice)) return '';
  let text = '';
  let remaining = limit - Buffer.byteLength(notice);
  for (const line of content.split('\n')) {
    const bytes = Buffer.byteLength(line + '\n');
    if (bytes <= remaining) {
      text += line + '\n';
      remaining -= bytes;
    } else if (!line.includes('{') && !line.includes('[')) {
      for (const character of line) {
        const size = Buffer.byteLength(character);
        if (size > remaining) break;
        text += character;
        remaining -= size;
      }
      break;
    }
  }
  return text + notice;
}

interface LiveDelegationQueueOptions {
  state: () => string;
  dispatch: (request: LiveBackendRequest) => Promise<void>;
  missing: (delegationId: string) => void;
  failed: () => void;
}

interface PendingDelegation {
  delegation: LiveDelegation;
  deadline: ReturnType<typeof setTimeout>;
  settleTimer?: ReturnType<typeof setTimeout>;
  ready: boolean;
}

/** Orders native delegation windows and bounds missing transcript waits and queued admissions. */
export class LiveDelegationQueue {
  readonly #context: LiveConversationContext;
  readonly #options: LiveDelegationQueueOptions;
  #pending = new Map<string, PendingDelegation>();
  #chain = Promise.resolve();
  #queued = 0;
  #closed = false;

  constructor(context: LiveConversationContext, options: LiveDelegationQueueOptions) {
    this.#context = context;
    this.#options = options;
  }

  transcript(fragment: LiveTranscriptFragment): void {
    if (this.#closed) return;
    this.#context.add(fragment);
    for (const pending of this.#pending.values()) {
      if (!pending.ready && this.#context.isInputFor(pending.delegation, fragment)) {
        this.#waitForTail(pending);
      }
    }
    this.#drain();
  }

  #waitForTail(pending: PendingDelegation): void {
    clearTimeout(pending.settleTimer);
    // Delegation may fall in silence, where no transcript fragment can overlap its offset.
    pending.settleTimer = setTimeout(() => this.#ready(pending), 500);
  }

  #ready(pending: PendingDelegation): void {
    pending.ready = true;
    this.#drain();
  }

  #drain(): void {
    for (const pending of this.#pending.values()) {
      if (!pending.ready && !this.#context.hasTranscriptAtOffset(pending.delegation)) return;
      clearTimeout(pending.deadline);
      clearTimeout(pending.settleTimer);
      this.#pending.delete(pending.delegation.id);
      this.#enqueue(pending.delegation);
    }
  }

  accept(delegation: LiveDelegation): void {
    if (this.#closed) return;
    if (this.#pending.size + this.#queued >= 32) {
      this.#options.failed();
      return;
    }
    this.#context.reserve(delegation);
    const pending: PendingDelegation = {
      delegation,
      deadline: setTimeout(() => this.#ready(pending), 2_000),
      ready: false,
    };
    this.#pending.set(delegation.id, pending);
    if (this.#context.hasInput(delegation)) this.#waitForTail(pending);
    this.#drain();
  }

  close(): void {
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.deadline);
      clearTimeout(pending.settleTimer);
    }
    this.#pending.clear();
  }

  #enqueue(delegation: LiveDelegation): void {
    const request = this.#context.delegate(delegation);
    this.#queued++;
    this.#chain = this.#chain
      .then(async () => {
        if (this.#closed) return;
        if (request) {
          await this.#options.dispatch({
            ...request,
            context: `${request.context}\nCurrent application context: ${this.#options.state()}`,
          });
        } else {
          this.#options.missing(delegation.id);
        }
      })
      .catch(() => {
        if (!this.#closed) this.#options.failed();
      })
      .finally(() => {
        this.#queued--;
      });
  }
}
