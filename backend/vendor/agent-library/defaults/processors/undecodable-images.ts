import { createHash } from 'node:crypto';
import type {
  FilePart,
  ImagePart,
  ModelMessage,
  TextPart,
  ToolResultPart,
} from '@ai-sdk/provider-utils';
import { getAgentLogger } from '../../types/logger.ts';
import { TtlLruCache } from '../../util/ttl-lru-cache.ts';
import { isRecord } from '../../util/type-guards.ts';

/**
 * Reports whether image bytes decode completely. It must be deterministic: its verdict decides
 * the bytes of every later request, so a verdict that flips between steps breaks the
 * prompt-cache prefix. Verdicts are memoized per function, so pass the same function on every
 * run. When it throws, the image is sent unchecked and nothing is memoized.
 */
export type ImageValidator = (data: Uint8Array) => Promise<boolean>;

type InlineData = { data: string | Uint8Array; mediaType?: string };
type ToolResultItem = Extract<ToolResultPart['output'], { type: 'content' }>['value'][number];

const URL_SCHEME = /^[a-z][a-z\d+.-]*:/i;
const NOTE_MEDIA_TYPE = /^image\/[a-z\d.+-]{1,40}$/i;
const verdicts = new WeakMap<ImageValidator, TtlLruCache<string, boolean>>();

function isImageMediaType(mediaType: unknown): mediaType is string {
  return typeof mediaType === 'string' && mediaType.startsWith('image/');
}

function omittedImage(mediaType: unknown): TextPart {
  const shown =
    typeof mediaType === 'string' && NOTE_MEDIA_TYPE.test(mediaType) ? mediaType : 'image';
  return {
    type: 'text',
    text: `[image omitted: this ${shown} file could not be decoded (truncated or corrupt). Ask the user to upload it again.]`,
  };
}

/** Inline bytes of an image or file part, read the way the AI SDK reads them; `null` for a URL. */
function inlineData(content: unknown): InlineData | null {
  if (content instanceof Uint8Array) {
    return { data: content };
  }
  if (content instanceof ArrayBuffer) {
    return { data: new Uint8Array(content) };
  }
  if (typeof content !== 'string') {
    return null;
  }
  if (content.startsWith('data:')) {
    const comma = content.indexOf(',');
    if (comma < 0) {
      return null;
    }
    const mediaType = content.slice('data:'.length, comma).split(';')[0];
    return { data: content.slice(comma + 1), mediaType: mediaType || undefined };
  }
  return URL_SCHEME.test(content) ? null : { data: content };
}

async function decodes(data: string | Uint8Array, validate: ImageValidator): Promise<boolean> {
  let cache = verdicts.get(validate);
  if (!cache) {
    cache = new TtlLruCache<string, boolean>({ maxEntries: 1_000 });
    verdicts.set(validate, cache);
  }
  const digest = createHash('sha256').update(data).digest('hex');
  const known = cache.get(digest);
  if (known !== undefined) {
    return known;
  }
  let verdict: boolean;
  try {
    verdict = await validate(typeof data === 'string' ? Buffer.from(data, 'base64') : data);
  } catch (error) {
    getAgentLogger().warn('[HistoryDoctor] image check failed; sending the image unchecked', {
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
  cache.set(digest, verdict);
  return verdict;
}

async function mapChanged<T>(
  items: readonly T[],
  heal: (item: T) => Promise<T | null>,
): Promise<T[] | null> {
  let changed: T[] | null = null;
  for (let index = 0; index < items.length; index++) {
    const healed = await heal(items[index]);
    if (healed) {
      changed ??= [...items];
      changed[index] = healed;
    }
  }
  return changed;
}

async function healUserPart(
  part: TextPart | ImagePart | FilePart,
  validate: ImageValidator,
): Promise<TextPart | null> {
  if (part.type !== 'image' && part.type !== 'file') {
    return null;
  }
  const inline = inlineData(part.type === 'image' ? part.image : part.data);
  if (!inline) {
    return null;
  }
  const mediaType = inline.mediaType ?? part.mediaType;
  if (part.type === 'file' && !isImageMediaType(mediaType)) {
    return null;
  }
  return (await decodes(inline.data, validate)) ? null : omittedImage(mediaType);
}

async function healToolResultItem(
  item: ToolResultItem,
  validate: ImageValidator,
): Promise<ToolResultItem | null> {
  if (!isRecord(item)) {
    return null;
  }
  if (item.type !== 'image-data' && item.type !== 'file-data' && item.type !== 'media') {
    return null;
  }
  if (typeof item.data !== 'string') {
    return null;
  }
  if (item.type !== 'image-data' && !isImageMediaType(item.mediaType)) {
    return null;
  }
  return (await decodes(item.data, validate)) ? null : omittedImage(item.mediaType);
}

async function healMessage(
  message: ModelMessage,
  validate: ImageValidator,
): Promise<ModelMessage | null> {
  if (message.role === 'user' && Array.isArray(message.content)) {
    const content = await mapChanged(message.content, (part) => healUserPart(part, validate));
    return content ? { ...message, content } : null;
  }
  if (message.role !== 'tool' || !Array.isArray(message.content)) {
    return null;
  }
  const content = await mapChanged(message.content, async (part) => {
    if (
      part.type !== 'tool-result' ||
      !isRecord(part.output) ||
      part.output.type !== 'content' ||
      !Array.isArray(part.output.value)
    ) {
      return null;
    }
    const value = await mapChanged(part.output.value, (item) => healToolResultItem(item, validate));
    return value ? { ...part, output: { ...part.output, value } } : null;
  });
  return content ? { ...message, content } : null;
}

export async function omitUndecodableImages(
  history: readonly ModelMessage[],
  validate: ImageValidator,
): Promise<ModelMessage[] | null> {
  return mapChanged(history, (message) => healMessage(message, validate));
}
