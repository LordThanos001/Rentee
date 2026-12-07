import { getAgentLogger } from '../types/logger.ts';
import type { ToolOutput, ToolOutputMultiContent } from '../types/tool-output.ts';

/**
 * Base64 bytes that all images and files returned by tools in one model step
 * may total. 6 MiB leaves room for text and JSON under the 10 MiB history
 * record limit; a normalized image is at most 4 MiB, a real photo or screenshot
 * at 1568 px is 0.2 to 0.8 MiB, so six to seven screenshots or the 5.5 MB
 * incident batch pass unchanged.
 */
export const DEFAULT_TOOL_MEDIA_STEP_BUDGET_BYTES = 6 * 1024 * 1024;

export interface MediaBytes {
  data: Uint8Array;
  mediaType: string;
  filename?: string;
}

/**
 * Returns an encoding of the image whose base64 is at most `targetBase64Bytes`,
 * or null when no encoding fits. Must be deterministic for identical input, as
 * the result is stored in history and re-sent on every later step.
 */
export type ImageShrinker = (
  image: MediaBytes,
  targetBase64Bytes: number,
) => Promise<MediaBytes | null>;

export interface ToolMediaBudgetConfig {
  /** Base64 bytes shared by all media returned by tools in one model step. */
  stepBudgetBytes: number;
  /** Shrinks the largest images of a result that would exceed the remaining budget. */
  shrinkImage?: ImageShrinker;
}

export interface MediaStore {
  /** Writes media bytes under an agent-storage path; rejects when the write did not happen. */
  write(path: string, bytes: Uint8Array): Promise<void>;
}

export interface MediaAdmission {
  output: ToolOutput;
  /** Base64 bytes this result consumed from the step budget. */
  consumedBytes: number;
  /** Media parts shrunk before admission. */
  shrunk: number;
  /** Agent-storage paths of media stored instead of sent. */
  stored: string[];
  /** Media parts neither sent nor stored because no store was available or its write failed. */
  omitted: number;
}

type MediaPart = ToolOutputMultiContent['parts'][number];

type BinaryToolOutput = Exclude<ToolOutput, string>;

interface Fitted {
  parts: MediaPart[];
  consumedBytes: number;
  shrunk: number;
  /** Indices into `parts` whose media does not fit even after shrinking. */
  overflow: number[];
}

const EXTENSION_BY_MEDIA_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
};

/** Base64 length of a payload, without encoding it. */
export function base64LengthOf(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4;
}

function mediaOf(part: MediaPart): MediaBytes | null {
  if (part.kind === 'image') return part.image;
  if (part.kind === 'file') return part.file;
  return null;
}

function partSize(part: MediaPart): number {
  const media = mediaOf(part);
  return media ? base64LengthOf(media.data.byteLength) : 0;
}

function withMedia(part: MediaPart, media: MediaBytes): MediaPart {
  if (part.kind === 'image') {
    return { kind: 'image', image: { ...part.image, ...media } };
  }
  if (part.kind === 'file') {
    return { kind: 'file', file: { ...part.file, ...media } };
  }
  return part;
}

function partsOf(output: BinaryToolOutput): MediaPart[] {
  switch (output.type) {
    case 'image':
      return [{ kind: 'image', image: output.image }];
    case 'images':
      return output.images.map((image) => ({ kind: 'image', image }));
    case 'file':
      return [{ kind: 'file', file: output.file }];
    case 'multi-content':
      return output.parts;
  }
}

/** Rebuilds the original variant when only bytes changed, so provider conversion is unchanged. */
function sameShape(output: BinaryToolOutput, parts: MediaPart[]): ToolOutput {
  switch (output.type) {
    case 'image':
      return parts[0]?.kind === 'image' ? { ...output, image: parts[0].image } : output;
    case 'images':
      return {
        ...output,
        images: parts.flatMap((part) => (part.kind === 'image' ? [part.image] : [])),
      };
    case 'file':
      return parts[0]?.kind === 'file' ? { ...output, file: parts[0].file } : output;
    case 'multi-content':
      return { ...output, parts };
  }
}

function rebuild(output: BinaryToolOutput, fitted: Fitted): ToolOutput {
  const { parts } = fitted;
  if (fitted.shrunk === 0 && fitted.overflow.length === 0) return output;
  if (fitted.overflow.length === 0) return sameShape(output, parts);
  if (output.type !== 'multi-content' && parts.every((part) => part.kind === 'text')) {
    const texts = parts.flatMap((part) => (part.kind === 'text' ? [part.text] : []));
    return [output.description, ...texts].filter((text) => text !== undefined).join('\n\n');
  }
  return {
    type: 'multi-content',
    ...(output.description !== undefined ? { description: output.description } : {}),
    parts,
  };
}

function formatBytes(bytes: number): string {
  return `${bytes.toLocaleString('en-US')} bytes`;
}

function describeMedia(media: MediaBytes): string {
  const name = media.filename ? `${media.filename}, ` : '';
  return `${name}${media.mediaType}, ${formatBytes(media.data.byteLength)}`;
}

function extensionOf(media: MediaBytes): string {
  const fromName = media.filename?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  return EXTENSION_BY_MEDIA_TYPE[media.mediaType] ?? fromName ?? 'bin';
}

/** Only an image in a format the host normalizer handles can be reopened as an image by ReadFiles. */
function viewableByReadFiles(media: MediaBytes): boolean {
  return media.mediaType.startsWith('image/') && media.mediaType in EXTENSION_BY_MEDIA_TYPE;
}

function storedReference(path: string, media: MediaBytes): string {
  const followUp = viewableByReadFiles(media)
    ? 'Read that path in a later step to view it.'
    : 'It is too large to include in this step.';
  return (
    `Tool result stored at: ${path} (${describeMedia(media)}). ` +
    `It did not fit this step's shared media budget. ${followUp}`
  );
}

function omittedNotice(
  media: MediaBytes,
  stepBudgetBytes: number,
  reason: 'no-store' | 'write-failed',
): string {
  const cause = reason === 'no-store' ? 'no agent storage is available' : 'it could not be stored';
  return (
    `[Omitted: ${describeMedia(media)}. This step's shared media budget of ` +
    `${formatBytes(stepBudgetBytes)} of base64 is exhausted and ${cause}. ` +
    'Request it again in a later step, with fewer items per call.]'
  );
}

/**
 * Fits a result's media into the remaining budget: images are shrunk largest
 * first, each toward the size that would close the deficit (or an equal share
 * of the remaining budget when that is larger), and media still over budget
 * is reported as overflow for the caller to store or omit.
 */
async function fitParts(
  parts: MediaPart[],
  remaining: number,
  shrink: ImageShrinker | undefined,
): Promise<Fitted> {
  const sizes = parts.map(partSize);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (total <= remaining) {
    return { parts, consumedBytes: total, shrunk: 0, overflow: [] };
  }

  const fitted = [...parts];
  let deficit = total - remaining;
  let shrunk = 0;
  const images = parts
    .map((part, index) => ({ index, media: mediaOf(part) }))
    .filter(({ media }) => media?.mediaType.startsWith('image/'))
    .sort((a, b) => sizes[b.index] - sizes[a.index]);
  const equalShare = Math.floor(remaining / Math.max(images.length, 1));

  if (shrink) {
    for (const { index, media } of images) {
      if (deficit <= 0) break;
      const target = Math.max(sizes[index] - deficit, equalShare);
      if (target <= 0 || target >= sizes[index] || !media) continue;
      const smaller = await shrink(media, target);
      if (!smaller) continue;
      const size = base64LengthOf(smaller.data.byteLength);
      if (size >= sizes[index]) continue;
      fitted[index] = withMedia(parts[index], smaller);
      deficit -= sizes[index] - size;
      sizes[index] = size;
      shrunk += 1;
    }
  }

  const overflow: number[] = [];
  if (deficit > 0) {
    const bySize = parts
      .map((_, index) => index)
      .filter((index) => sizes[index] > 0)
      .sort((a, b) => sizes[b] - sizes[a]);
    for (const index of bySize) {
      if (deficit <= 0) break;
      overflow.push(index);
      deficit -= sizes[index];
    }
  }
  const overflowSet = new Set(overflow);
  const consumedBytes = sizes.reduce(
    (sum, size, index) => (overflowSet.has(index) ? sum : sum + size),
    0,
  );
  return { parts: fitted, consumedBytes, shrunk, overflow: overflow.sort((a, b) => a - b) };
}

/**
 * One model step's shared media budget. Results are admitted in the order they
 * complete and consume the budget as they go; `beginStep` restores it for the
 * next step.
 */
export class StepMediaBudget {
  readonly #config: ToolMediaBudgetConfig;
  readonly #store: MediaStore | null;
  #remaining: number;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(config: ToolMediaBudgetConfig, store?: MediaStore) {
    this.#config = config;
    this.#store = store ?? null;
    this.#remaining = config.stepBudgetBytes;
  }

  get remainingBytes(): number {
    return this.#remaining;
  }

  beginStep(): void {
    this.#remaining = this.#config.stepBudgetBytes;
  }

  /**
   * Admits a tool result against the remaining budget. Media that fits passes
   * unchanged; over budget, the largest images are shrunk, and media that still
   * does not fit is stored and replaced by a text reference, or replaced by an
   * omission notice when no store is available.
   */
  admit(output: ToolOutput, call: { toolCallId: string }): Promise<MediaAdmission> {
    const run = this.#queue.then(() => this.#admit(output, call));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #admit(output: ToolOutput, call: { toolCallId: string }): Promise<MediaAdmission> {
    if (typeof output === 'string') {
      return { output, consumedBytes: 0, shrunk: 0, stored: [], omitted: 0 };
    }
    const fitted = await fitParts(partsOf(output), this.#remaining, this.#config.shrinkImage);
    const stored: string[] = [];
    let omitted = 0;
    for (const index of fitted.overflow) {
      const media = mediaOf(fitted.parts[index]);
      if (!media) continue;
      const path = `tool-results/${call.toolCallId}-${index}.${extensionOf(media)}`;
      const outcome = await this.#storeMedia(path, media.data, call.toolCallId);
      if (outcome === 'stored') {
        stored.push(path);
        fitted.parts[index] = { kind: 'text', text: storedReference(path, media) };
      } else {
        omitted += 1;
        fitted.parts[index] = {
          kind: 'text',
          text: omittedNotice(media, this.#config.stepBudgetBytes, outcome),
        };
      }
    }
    this.#remaining -= fitted.consumedBytes;
    return {
      output: rebuild(output, fitted),
      consumedBytes: fitted.consumedBytes,
      shrunk: fitted.shrunk,
      stored,
      omitted,
    };
  }

  async #storeMedia(
    path: string,
    data: Uint8Array,
    toolCallId: string,
  ): Promise<'stored' | 'no-store' | 'write-failed'> {
    if (!this.#store) return 'no-store';
    try {
      await this.#store.write(path, data);
      return 'stored';
    } catch (error) {
      getAgentLogger().warn('[StepMediaBudget] Tool media could not be stored', {
        toolCallId,
        path,
        error,
      });
      return 'write-failed';
    }
  }
}
