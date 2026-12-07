import { readFilesSchema, type ReadFilesArgs } from './file-read.definitions.ts';
import { formatFilesOutput, readTextEntry, type FileResultEntry } from './file-read.ts';
import { ToolModel, type ToolExecuteResult, type ToolExecuteContext } from './tool-model.ts';
import type { AgentStorage } from '../storage/agent-storage.ts';
import { getMimeType } from '../storage/mime-utils.ts';
import type { ToolOutput, ToolOutputMultiContent } from '../types/tool-output.ts';
import { getAgentLogger } from '../types/logger.ts';

const COMPONENT_NAME = 'ReadFiles';

/**
 * Brings an image within what the host's model provider accepts (format, edge
 * and byte size), labelled by what its bytes decode as, or returns null when it
 * cannot, in which case the file is described in text. The result is stored in
 * history, so it must be deterministic for identical input.
 */
export type ImageNormalizer = (
  data: Uint8Array,
) => Promise<{ data: Uint8Array; mediaType: string } | null>;

type ReadFileEntry =
  | FileResultEntry
  | { filePath: string; image: { data: Uint8Array; mediaType: string } };

function imageMediaType(filePath: string): string | null {
  const mediaType = getMimeType(filePath);
  return mediaType.startsWith('image/') && mediaType !== 'image/svg+xml' ? mediaType : null;
}

function imageHeader(result: {
  filePath: string;
  image: { data: Uint8Array; mediaType: string };
}): string {
  return `=== ${result.filePath} (${result.image.mediaType}, ${result.image.data.byteLength.toLocaleString('en-US')} bytes) ===`;
}

function entryText(result: ReadFileEntry): string {
  return 'image' in result ? imageHeader(result) : formatFilesOutput([result]);
}

/**
 * Text results read as one sectioned document. An image file is returned as an
 * image the model can see, headed by its path, media type and size, so media
 * the tool media budget stored in a later step can be opened by path.
 */
function formatReadOutput(results: ReadFileEntry[]): ToolOutput {
  const images = results.filter((result) => 'image' in result);
  if (images.length === 0) {
    return results.map(entryText).join('\n\n');
  }
  if (results.length === 1 && 'image' in results[0]) {
    return { type: 'image', image: results[0].image, description: imageHeader(results[0]) };
  }
  const parts: ToolOutputMultiContent['parts'] = [];
  for (const result of results) {
    parts.push({ kind: 'text', text: entryText(result) });
    if ('image' in result) {
      parts.push({ kind: 'image', image: result.image });
    }
  }
  return { type: 'multi-content', parts };
}

function uiEntry(result: ReadFileEntry): { filePath: string; content?: string; error?: string } {
  if ('image' in result) {
    return { filePath: result.filePath, content: imageHeader(result) };
  }
  return result;
}

export class ReadFilesTool extends ToolModel<ReadFilesArgs> {
  #agentStorage: AgentStorage;
  #normalizeImage: ImageNormalizer | null;

  /**
   * Without `normalizeImage`, every file is read as UTF-8 text. With it, image
   * files are returned as images the model can see, each passed through the
   * normalizer first.
   */
  constructor(params: { agentStorage: AgentStorage; normalizeImage?: ImageNormalizer }) {
    super({
      name: 'ReadFiles',
      description:
        'Read one or more files from agent storage. Paths without a branch prefix default to "source/" (project files).\n' +
        'Use explicit prefixes to read from other branches:\n' +
        '  - "source/" — project source files (default)\n' +
        '  - "tool-results/" — stored tool results from this session\n' +
        '  - "logs/" — historical runtime logs (server + client)\n' +
        '  - "files/" — user-uploaded files\n' +
        (params.normalizeImage ? 'Image files are returned as images. ' : '') +
        'Search large files first, then read relevant sections with viewRanges.',
      toolType: 'function',
      isStreaming: false,
      parametersSchema: readFilesSchema,
      skipOffload: true,
    });
    this.#agentStorage = params.agentStorage;
    this.#normalizeImage = params.normalizeImage ?? null;
  }

  getComponentName(): string {
    return COMPONENT_NAME;
  }

  async execute(input: ReadFilesArgs, _ctx: ToolExecuteContext): Promise<ToolExecuteResult> {
    const logger = getAgentLogger();
    const files = input.paths || [];
    if (!files.length) {
      return { output: 'Read files tool called without paths', uiProps: { files: [] } };
    }

    logger.debug(`[ReadFilesTool] Reading ${files.length} file(s): ${files.join(', ')}`);

    try {
      const buffers = await Promise.all(files.map((p) => this.#agentStorage.readFile(p)));

      const normalizeImage = this.#normalizeImage;
      const filesContentWithErrors = await Promise.all(
        buffers.map(async (buf, index): Promise<ReadFileEntry> => {
          const filePath = files[index]!;
          if (!buf) {
            return { filePath, error: `The file does not exist: ${filePath}` };
          }
          const mediaType = normalizeImage ? imageMediaType(filePath) : null;
          if (normalizeImage && mediaType) {
            return readImage(normalizeImage, filePath, buf, mediaType);
          }
          return readTextEntry(filePath, buf, input.viewRanges?.[index]);
        }),
      );

      return {
        output: formatReadOutput(filesContentWithErrors),
        uiProps: { files: filesContentWithErrors.map(uiEntry) },
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('[ReadFilesTool] Error', { message });
      return {
        output: JSON.stringify({ error: message }),
        uiProps: { files: [], error: message },
      };
    }
  }
}

async function readImage(
  normalize: ImageNormalizer,
  filePath: string,
  buf: Buffer,
  mediaType: string,
): Promise<ReadFileEntry> {
  const normalized = await normalize(new Uint8Array(buf));
  if (!normalized) {
    return {
      filePath,
      error: `Image (${mediaType}, ${buf.byteLength.toLocaleString('en-US')} bytes) could not be prepared for the model; it cannot be viewed`,
    };
  }
  return { filePath, image: normalized };
}
