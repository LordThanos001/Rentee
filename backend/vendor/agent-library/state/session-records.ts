import { isRecord } from '../util/type-guards.ts';

/** Raw append-only session evidence, before checkpoint filtering or snapshot projection. */
export interface SessionRecord {
  seq: number;
  data: unknown;
}

/**
 * Unavailable payloads retain their position; only the consumer knows which evidence is needed.
 * `lost` marks a payload that will never become readable; runtimes that predate the flag treat it
 * as any other unavailable payload.
 */
export type SessionRecordResult = SessionRecord | { seq: number; unavailable: string; lost?: true };

/** S3-backed rows are resolved by session and sequence only when the consumer reaches them. */
export type SessionRecordEntry = SessionRecordResult | { seq: number; deferred: true };

export interface SessionRecordLoadOptions {
  /** Maximum number of newest records preceding beforeSeq. */
  limit: number;
  beforeSeq?: number;
}

/** Validate ordered evidence without dropping unavailable rows or inventing their payloads. */
export function readSessionRecords(records: unknown): SessionRecordEntry[] {
  if (!Array.isArray(records)) {
    throw new Error('Session records unavailable');
  }
  return records.map((record) => {
    if (
      !isRecord(record) ||
      typeof record.seq !== 'number' ||
      !Number.isSafeInteger(record.seq) ||
      record.seq < 1
    ) {
      throw new Error('Session record unavailable or invalid');
    }
    if (record.deferred === true && !('data' in record) && !('unavailable' in record)) {
      return { seq: record.seq, deferred: true };
    }
    if ('deferred' in record) {
      throw new Error('Invalid deferred session record');
    }
    if (
      typeof record.unavailable === 'string' &&
      record.unavailable.length > 0 &&
      !('data' in record)
    ) {
      return {
        seq: record.seq,
        unavailable: record.unavailable,
        ...(record.lost === true && { lost: true }),
      };
    }
    if (!isRecord(record.data) || 'unavailable' in record) {
      throw new Error('Session record unavailable or invalid');
    }
    return { seq: record.seq, data: record.data };
  });
}

/** A single-record reply must resolve the requested sequence, never substitute another row. */
export function readSessionRecord(record: unknown, seq: number): SessionRecordResult {
  const [result] = readSessionRecords([record]);
  if (result.seq !== seq || 'deferred' in result) {
    throw new Error('Session record unavailable or mismatched');
  }
  return result;
}
