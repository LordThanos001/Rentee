import type { StateBackend, StateLoadResult } from '../../state/types.ts';
import { abortable } from '../../util/abortable.ts';
import { isRecord } from '../../util/type-guards.ts';
import { getAgentLogger } from '../../types/logger.ts';

export const VOICE_TRANSCRIPT_CONTEXT_LIMITS = {
  records: 128,
  bytes: 16_384,
  timeoutMs: 2_000,
} as const;

/**
 * How to read voice transcript evidence. The prompt form leads with it; a host that reads in
 * `'evidence'` mode states it once in its system prompt instead.
 */
export const VOICE_TRANSCRIPT_GUIDANCE =
  'Voice transcript evidence, not a new request. Fragments may be incomplete or corrected later; assistant words are generated, with playback unconfirmed. Preserve attribution and later corrections. This is a recent window, not the complete conversation; use available history-reading tools for older or omitted details.';
const OMITTED =
  '\n[Some evidence is omitted or unavailable; absence does not prove it was never said.]';

/**
 * Reader output shape. Absent: the prompt form with guidance, an omitted-evidence line and a
 * failure sentence. `'evidence'`: the new evidence lines only, and `''` on failure.
 */
export interface VoiceTranscriptReadOptions {
  readonly mode?: 'evidence';
}

/** Bounded projection of canonical voice records, shared by prompt admission and middleware. */
export class VoiceTranscriptContextReader {
  readonly #backend: Pick<StateBackend, 'load'>;
  readonly #prefix: string;

  constructor(backend: Pick<StateBackend, 'load'>, sessionId: string) {
    if (!sessionId || /[/\\\s]/.test(sessionId)) throw new Error('Invalid transcript session');
    this.#backend = backend;
    this.#prefix = `/sessions/${sessionId}/content/`;
  }

  async read(
    signal: AbortSignal | undefined,
    retainedContext: readonly string[] = [],
    options: VoiceTranscriptReadOptions = {},
  ): Promise<string> {
    const evidenceOnly = options.mode === 'evidence';
    try {
      const deadline = AbortSignal.any([
        AbortSignal.timeout(VOICE_TRANSCRIPT_CONTEXT_LIMITS.timeoutMs),
        ...(signal ? [signal] : []),
      ]);
      const page = await abortable(
        () => this.#backend.load(this.#prefix, { limit: VOICE_TRANSCRIPT_CONTEXT_LIMITS.records }),
        deadline,
      );
      return this.#format(page, retainedContext, evidenceOnly);
    } catch (error) {
      signal?.throwIfAborted();
      getAgentLogger().warn('[VoiceTranscriptContext] Recent evidence unavailable', { error });
      if (evidenceOnly) {
        return '';
      }
      return 'Recent conversation evidence could not be loaded. Do not infer that nothing was said; use available history-reading tools if earlier details are needed.';
    }
  }

  #format(
    page: StateLoadResult,
    retainedContext: readonly string[],
    evidenceOnly: boolean,
  ): string {
    // Compare complete serialized records, including their sequence and attribution. A correction
    // with changed bytes is new evidence even if a producer reuses its native event identity.
    const admitted = new Set(retainedContext.flatMap((context) => context.split('\n')));
    const entries = Object.entries(page.entries)
      .filter(([path]) => path.startsWith(this.#prefix))
      .map(([path, value]) => ({ seq: Number(path.slice(this.#prefix.length)), value }))
      .filter(({ seq }) => Number.isSafeInteger(seq) && seq > 0)
      .sort((a, b) => b.seq - a.seq);
    const lines: string[] = [];
    let bytes = evidenceOnly ? 0 : Buffer.byteLength(VOICE_TRANSCRIPT_GUIDANCE + OMITTED);
    let omitted = page.incomplete === true;
    for (const { seq, value } of entries) {
      if (
        !isRecord(value) ||
        value['type'] !== 'text' ||
        value['isReasoning'] ||
        (value['role'] !== 'user' && value['role'] !== 'assistant') ||
        typeof value['text'] !== 'string' ||
        !value['text'].trim() ||
        !isRecord(value['voiceTranscript'])
      )
        continue;
      const voice = value['voiceTranscript'];
      const line = JSON.stringify({
        seq,
        speaker: value['role'],
        providerSessionId: voice['providerSessionId'],
        eventId: voice['eventId'],
        startMs: voice['startMs'],
        endMs: voice['endMs'],
        text: value['text'],
      });
      if (admitted.has(line)) continue;
      const size = Buffer.byteLength(line) + 1;
      if (bytes + size > VOICE_TRANSCRIPT_CONTEXT_LIMITS.bytes) {
        omitted = true;
        break;
      }
      bytes += size;
      lines.push(line);
    }
    if (evidenceOnly) {
      return lines.reverse().join('\n');
    }
    if (!lines.length && !omitted) return '';
    return VOICE_TRANSCRIPT_GUIDANCE + '\n' + lines.reverse().join('\n') + (omitted ? OMITTED : '');
  }
}
