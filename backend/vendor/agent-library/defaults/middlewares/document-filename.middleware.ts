import type { LanguageModelV3Message, LanguageModelV3ToolResultOutput } from '@ai-sdk/provider';
import type { LanguageModelMiddleware } from 'ai';
import {
  documentExtension,
  normalizeDocumentFilename,
  type DocumentExtension,
} from '../../files/document-filename.ts';
import { modelProtocol } from '../../util/model-protocol.ts';
import type { KernelModelMiddleware } from '../../kernel/middlewares/types.ts';

/**
 * Projects native document filenames on every model request, including retained
 * history and tool results. Only Converse receives its document-name rules;
 * canonical messages, bytes, and other media remain unchanged.
 */
export class DocumentFilenameMiddleware implements KernelModelMiddleware {
  readonly #isConverse: boolean;

  constructor(provider: string) {
    this.#isConverse = modelProtocol(provider) === 'bedrock-converse';
  }

  create(): LanguageModelMiddleware {
    return {
      specificationVersion: 'v3',
      transformParams: async ({ params }) => {
        let changed = false;
        const prompt = params.prompt.map((message) => {
          const projected = this.#projectMessage(message);
          changed ||= projected !== message;
          return projected;
        });
        return changed ? { ...params, prompt } : params;
      },
    };
  }

  #projectMessage(message: LanguageModelV3Message): LanguageModelV3Message {
    let changed = false;
    if (message.role === 'user') {
      const content = message.content.map((part) => {
        const projected = part.type === 'file' ? this.#projectDocument(part) : part;
        changed ||= projected !== part;
        return projected;
      });
      return changed ? { ...message, content } : message;
    }

    if (message.role === 'tool') {
      const content = message.content.map((part) => {
        if (part.type !== 'tool-result') {
          return part;
        }
        const output = this.#projectToolOutput(part.output);
        if (output === part.output) {
          return part;
        }
        changed = true;
        return { ...part, output };
      });
      return changed ? { ...message, content } : message;
    }

    return message;
  }

  #projectToolOutput(output: LanguageModelV3ToolResultOutput): LanguageModelV3ToolResultOutput {
    if (output.type !== 'content') {
      return output;
    }
    let changed = false;
    const value = output.value.map((part) => {
      const projected = part.type === 'file-data' ? this.#projectDocument(part) : part;
      changed ||= projected !== part;
      return projected;
    });
    return changed ? { ...output, value } : output;
  }

  #projectDocument<T extends { mediaType: string; filename?: string }>(part: T): T {
    const extension = documentExtension(part.mediaType);
    if (!extension) {
      return part;
    }
    const filename = this.#filenameForProvider(part.filename, extension);
    return filename === part.filename ? part : { ...part, filename };
  }

  #filenameForProvider(filename: string | undefined, extension: DocumentExtension): string {
    const normalized = normalizeDocumentFilename(filename, extension);
    if (!this.#isConverse) {
      return normalized;
    }

    // The Converse adapter strips the extension itself; document.name must then fit
    // https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_DocumentBlock.html
    const basename = normalized
      .slice(0, -(extension.length + 1))
      .replace(/[^A-Za-z0-9 \-()[\]]+/g, ' ')
      .replace(/ +/g, ' ')
      .trim()
      .slice(0, 200)
      .trim();
    return `${basename || 'document'}.${extension}`;
  }
}
