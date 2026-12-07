import { createHash } from 'node:crypto';
import { isRecord } from '../util/type-guards.ts';

export type CompactionArchive = {
  path: string;
  digest: string;
  representationVersion: 1;
  messageCount: number;
};
export type CompactionIdentity = {
  version: 1;
  decisionId: string;
  previousDecisionId: string | null;
  firstRetiredMid: string;
  lastRetiredMid: string;
  firstKeptMid: string;
  finalizeThroughMid: string;
  projectionPolicyVersion: 1;
};
export type CompactionDecision = CompactionIdentity & {
  summary: string;
  archive: CompactionArchive;
};

export function compactionDecisionId(
  sessionId: string,
  predecessor: string | null,
  first: string,
  last: string,
  kept: string,
  finalizeThroughMid: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify([sessionId, predecessor, first, last, kept, finalizeThroughMid, 1]))
    .digest('hex');
}

export function readCompactionDecision(value: unknown): CompactionDecision | null {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    value.projectionPolicyVersion !== 1 ||
    typeof value.decisionId !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.decisionId) ||
    (value.previousDecisionId !== null &&
      (typeof value.previousDecisionId !== 'string' ||
        !/^[a-f0-9]{64}$/.test(value.previousDecisionId))) ||
    typeof value.firstRetiredMid !== 'string' ||
    !value.firstRetiredMid.trim() ||
    typeof value.lastRetiredMid !== 'string' ||
    !value.lastRetiredMid.trim() ||
    typeof value.firstKeptMid !== 'string' ||
    !value.firstKeptMid.trim() ||
    typeof value.finalizeThroughMid !== 'string' ||
    !value.finalizeThroughMid.trim() ||
    typeof value.summary !== 'string' ||
    !value.summary.trim()
  ) {
    return null;
  }
  const archive = value.archive;
  if (
    !isRecord(archive) ||
    archive.representationVersion !== 1 ||
    typeof archive.path !== 'string' ||
    !archive.path.trim() ||
    typeof archive.digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(archive.digest) ||
    typeof archive.messageCount !== 'number' ||
    !Number.isSafeInteger(archive.messageCount) ||
    archive.messageCount < 1
  ) {
    return null;
  }
  return {
    version: 1,
    decisionId: value.decisionId,
    previousDecisionId:
      typeof value.previousDecisionId === 'string' ? value.previousDecisionId : null,
    firstRetiredMid: value.firstRetiredMid,
    lastRetiredMid: value.lastRetiredMid,
    firstKeptMid: value.firstKeptMid,
    finalizeThroughMid: value.finalizeThroughMid,
    projectionPolicyVersion: 1,
    summary: value.summary,
    archive: {
      path: archive.path,
      digest: archive.digest,
      representationVersion: 1,
      messageCount: archive.messageCount,
    },
  };
}

/** Tagged values preserve bytes, URLs and undefined without colliding with authored JSON. */
export function encodeCompactionValue(value: unknown): unknown {
  if (value === undefined) {
    return { $compaction: 'undefined' };
  }
  if (value instanceof Uint8Array) {
    return { $compaction: 'bytes', value: Buffer.from(value).toString('base64') };
  }
  if (value instanceof URL) {
    return { $compaction: 'url', value: value.toString() };
  }
  if (Array.isArray(value)) {
    return value.map(encodeCompactionValue);
  }
  if (isRecord(value)) {
    const encoded = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, encodeCompactionValue(item)]),
    );
    return '$compaction' in value
      ? { $compaction: 'object', entries: Object.entries(encoded) }
      : encoded;
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value;
  }
  throw new Error('Unsupported canonical archive value');
}

export function decodeCompactionValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(decodeCompactionValue);
  }
  if (!isRecord(value)) {
    return value;
  }
  if (value.$compaction === 'undefined') {
    return undefined;
  }
  if (value.$compaction === 'bytes' && typeof value.value === 'string') {
    return new Uint8Array(Buffer.from(value.value, 'base64'));
  }
  if (value.$compaction === 'url' && typeof value.value === 'string') {
    return new URL(value.value);
  }
  if (value.$compaction === 'object' && Array.isArray(value.entries)) {
    const result: Record<string, unknown> = {};
    for (const pair of value.entries) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') {
        throw new Error('Invalid archive entry');
      }
      Object.defineProperty(result, pair[0], {
        value: decodeCompactionValue(pair[1]),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return result;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, decodeCompactionValue(item)]),
  );
}
