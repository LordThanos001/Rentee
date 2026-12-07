import type {
  LanguageModelV3Message,
  LanguageModelV3ToolResultOutput,
  LanguageModelV3ToolResultPart,
} from '@ai-sdk/provider';
import type { LanguageModelMiddleware } from 'ai';
import { documentExtension, normalizeDocumentFilename } from '../../files/document-filename.ts';
import { extractDocumentText } from '../../files/document-text.ts';
import type {
  KernelModelMiddleware,
  KernelModelMiddlewareContext,
} from '../../kernel/middlewares/types.ts';
import { abortable, combineAbortSignals } from '../../util/abortable.ts';
import { type ModelProtocol, modelProtocol } from '../../util/model-protocol.ts';
import { estimateToolResultPartTokens } from '../../util/token-estimation.ts';
import type { CompactionOptions } from './compaction.middleware.ts';
import { replaceOversizedText, storedResultThreshold } from './tool-result-compaction.ts';

const NATIVE_TOOL_RESULT_DOCUMENTS: Readonly<
  Record<ModelProtocol, ReadonlySet<string> | 'send-all'>
> = {
  'anthropic-messages': new Set(['application/pdf']),
  'bedrock-converse': 'send-all',
  'openai-responses': 'send-all',
  other: 'send-all',
};

const STORE_TIMEOUT_MS = 10_000;

type ToolResultContent = Extract<LanguageModelV3ToolResultOutput, { type: 'content' }>;
type ContentPart = ToolResultContent['value'][number];
type FileData = Extract<ContentPart, { type: 'file-data' }>;

interface DocumentRequest {
  readsAsText: (document: FileData) => boolean;
  modelId: string;
  signal: AbortSignal | undefined;
}

export interface ToolResultDocumentOptions {
  /**
   * The document texts of one tool result share this many tokens, or the stored pointer's size if
   * larger; a text past the budget is stored instead of sent.
   */
  maxSingleResultTokens: number;
  /**
   * Stores a text and returns its path; without it, or when it fails, a text past the budget is
   * clipped.
   */
  compactToolResult?: CompactionOptions['compactToolResult'];
}

/**
 * Sends a tool result's documents as text, on every request, to a protocol that would otherwise
 * drop them. Images, the protocol's native documents and canonical history stay unchanged. A text
 * past the `maxSingleResultTokens` budget is stored under `<toolCallId>-document-<part index>` and
 * replaced by a re-readable pointer; a document no codec reads becomes a note naming the file and
 * its type.
 */
export class ToolResultDocumentMiddleware implements KernelModelMiddleware {
  readonly #options: ToolResultDocumentOptions;
  readonly #texts = new WeakMap<FileData, Promise<string | null>>();
  readonly #pointers = new WeakMap<FileData, string>();

  constructor(options: ToolResultDocumentOptions) {
    this.#options = options;
  }

  create(ctx: KernelModelMiddlewareContext): LanguageModelMiddleware {
    return {
      specificationVersion: 'v3',
      transformParams: async ({ params, model }) => {
        const native = NATIVE_TOOL_RESULT_DOCUMENTS[modelProtocol(model.provider)];
        if (native === 'send-all') {
          return params;
        }
        const request: DocumentRequest = {
          readsAsText: (document) =>
            !document.mediaType.startsWith('image/') && !native.has(document.mediaType),
          modelId: model.modelId,
          signal: combineAbortSignals(ctx.abortSignal, params.abortSignal),
        };
        const prompt = await abortable(
          Promise.all(params.prompt.map((message) => this.#projectMessage(message, request))),
          request.signal,
        );
        const changed = prompt.some((message, index) => message !== params.prompt[index]);
        return changed ? { ...params, prompt } : params;
      },
    };
  }

  async #projectMessage(
    message: LanguageModelV3Message,
    request: DocumentRequest,
  ): Promise<LanguageModelV3Message> {
    if (message.role !== 'tool') {
      return message;
    }
    const content = await Promise.all(
      message.content.map((part) =>
        part.type === 'tool-result' ? this.#projectResult(part, request) : part,
      ),
    );
    const changed = content.some((part, index) => part !== message.content[index]);
    return changed ? { ...message, content } : message;
  }

  async #projectResult(
    part: LanguageModelV3ToolResultPart,
    request: DocumentRequest,
  ): Promise<LanguageModelV3ToolResultPart> {
    const output = part.output;
    if (output.type !== 'content') {
      return part;
    }
    const documents = output.value.map((item) =>
      item.type === 'file-data' && request.readsAsText(item) ? item : null,
    );
    if (documents.every((document) => document === null)) {
      return part;
    }
    const texts = await Promise.all(
      documents.map((document) => (document ? this.#text(document) : null)),
    );

    let budget = storedResultThreshold(this.#options.maxSingleResultTokens);
    const value: ContentPart[] = [];
    for (const [index, item] of output.value.entries()) {
      const document = documents[index];
      const text = texts[index];
      if (!document) {
        value.push(item);
        continue;
      }
      if (text === null) {
        value.push({ type: 'text', text: unreadableNote(document) });
        continue;
      }
      const tokens = estimateToolResultPartTokens({ type: 'text', value: text }, request.modelId);
      if (tokens <= budget) {
        budget -= tokens;
        value.push({ type: 'text', text });
        continue;
      }
      const storageKey = `${part.toolCallId}-document-${index}`;
      const replaced = await this.#replace(
        document,
        text,
        storageKey,
        part.toolName,
        budget,
        request,
      );
      value.push({ type: 'text', text: replaced });
    }
    return { ...part, output: { ...output, value } };
  }

  #text(document: FileData): Promise<string | null> {
    let text = this.#texts.get(document);
    if (!text) {
      text = extractHeadedText(document);
      this.#texts.set(document, text);
    }
    return text;
  }

  async #replace(
    document: FileData,
    text: string,
    storageKey: string,
    toolName: string,
    budget: number,
    request: DocumentRequest,
  ): Promise<string> {
    const cached = this.#pointers.get(document);
    if (cached) {
      return cached;
    }
    const { compactToolResult } = this.#options;
    const signal = AbortSignal.any([
      AbortSignal.timeout(STORE_TIMEOUT_MS),
      ...(request.signal ? [request.signal] : []),
    ]);
    const store: NonNullable<CompactionOptions['compactToolResult']> = compactToolResult
      ? (key, name, content) => abortable(() => compactToolResult(key, name, content), signal)
      : async () => null;
    const replaced = await replaceOversizedText(storageKey, toolName, text, budget, store);
    if (replaced.kind === 'pointer') {
      this.#pointers.set(document, replaced.text);
    }
    return replaced.text;
  }
}

async function extractHeadedText(document: FileData): Promise<string | null> {
  const extension = documentExtension(document.mediaType);
  const filename = extension
    ? normalizeDocumentFilename(document.filename, extension)
    : (document.filename ?? 'document');
  try {
    const extracted = await extractDocumentText({
      data: document.data,
      filename,
      mediaType: document.mediaType,
    });
    return `=== ${filename} ===\n${extracted}`;
  } catch {
    return null;
  }
}

function unreadableNote(document: FileData): string {
  const file = document.filename
    ? `"${document.filename}" (${document.mediaType})`
    : `a file of type ${document.mediaType}`;
  return `The tool returned ${file}, which could not be read as text.`;
}
