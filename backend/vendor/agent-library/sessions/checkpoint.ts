import type { ConversationMessage } from './types.ts';
import { isRecord } from '../util/type-guards.ts';

export const CHECKPOINT_TYPE = 'compaction-checkpoint';

/**
 * Upper bound on a serialized checkpoint message, in bytes.
 *
 * The checkpoint scan at turn start skips records that are temporarily unreadable. That is
 * only safe while every checkpoint row is stored inline in DynamoDB, where a read either
 * succeeds or is a permanent loss; the state store moves records to S3 at 350 KB after
 * compression, so a checkpoint that could reach that size could also be skipped. SessionManager
 * refuses to write a checkpoint above this cap.
 */
export const CHECKPOINT_MAX_BYTES = 256 * 1024;

export interface CheckpointData {
  type: typeof CHECKPOINT_TYPE;
  /**
   * @deprecated Always written as `0`. The seq is the DDB sort key, assigned at
   * write time, so the middleware that decides the cut has no seq to record.
   * Use {@link CheckpointData.firstKeptMid}.
   */
  firstKeptSeq: number;
  /** Assigned id of the first message KEPT — where a render resumes. */
  firstKeptMid?: string | null;
  summary: string | null;
  storedResults: string[];
  metadata: Record<string, unknown>;
}

export function isCheckpointMessage(msg: ConversationMessage): boolean {
  const data = msg.data;
  return isRecord(data) && data['type'] === CHECKPOINT_TYPE;
}

export function createCheckpointMessage(
  firstKeptSeq: number,
  summary: string | null,
  storedResults: string[],
  metadata: Record<string, unknown>,
  firstKeptMid: string | null = null,
): ConversationMessage {
  const data: CheckpointData = {
    type: CHECKPOINT_TYPE,
    firstKeptSeq,
    firstKeptMid,
    summary,
    storedResults,
    metadata,
  };
  return { role: 'system', timestamp: new Date().toISOString(), data };
}

/**
 * The checkpoint's payload, or null when the message is not a checkpoint.
 *
 * The single reader of the record's shape — so `CheckpointData` is enforced at
 * both ends rather than being a comment.
 */
export function readCheckpointData(msg: Pick<ConversationMessage, 'data'>): CheckpointData | null {
  const data = msg.data;
  if (!isRecord(data) || data['type'] !== CHECKPOINT_TYPE) return null;
  const firstKeptSeq = data['firstKeptSeq'];
  const firstKeptMid = data['firstKeptMid'];
  const summary = data['summary'];
  const storedResults = data['storedResults'];
  const metadata = data['metadata'];
  if (
    (firstKeptSeq !== undefined &&
      (typeof firstKeptSeq !== 'number' ||
        !Number.isSafeInteger(firstKeptSeq) ||
        firstKeptSeq < 0)) ||
    (firstKeptMid !== undefined &&
      firstKeptMid !== null &&
      (typeof firstKeptMid !== 'string' || !firstKeptMid.trim())) ||
    (summary !== null && typeof summary !== 'string') ||
    (storedResults !== undefined &&
      (!Array.isArray(storedResults) ||
        !storedResults.every((value) => typeof value === 'string'))) ||
    (metadata !== undefined && !isRecord(metadata))
  ) {
    throw new Error('Invalid durable checkpoint payload');
  }
  return {
    type: CHECKPOINT_TYPE,
    firstKeptSeq: typeof firstKeptSeq === 'number' ? firstKeptSeq : 0,
    firstKeptMid: typeof firstKeptMid === 'string' ? firstKeptMid : null,
    summary: typeof summary === 'string' ? summary : null,
    storedResults: Array.isArray(storedResults) ? storedResults : [],
    metadata: isRecord(metadata) ? metadata : {},
  };
}
