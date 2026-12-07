import { createHash } from 'node:crypto';
import { getAgentLogger } from '../types/logger.ts';
import { abortable } from '../util/abortable.ts';
import { applyToolOutputCharLimit } from '../defaults/middlewares/tool-output-limit.ts';
import type { ToolOutput } from '../types/tool-output.ts';
import { truncateTextMiddle } from '../util/truncate-text.ts';
import { formatToolResultForStorage, formatToolResultTextView } from './tool-result-format.ts';

export interface FileFirstConfig {
  /** Offload results exceeding this char count. Default: 2000 */
  offloadThreshold: number;
  /** Head lines to include in preview. Default: 5 */
  previewHeadLines: number;
  /** Tail lines to include in preview. Default: 5 */
  previewTailLines: number;
  /** Max chars per preview line. Default: 1000 */
  previewLineMaxChars: number;
  /** Total reference character budget, including paths and read hints. Default: 4000. */
  maxReferenceChars?: number;
  /** Write callback — returns true on success, false to fall back to inline. */
  write: (path: string, content: string) => Promise<boolean>;
}

export const DEFAULT_STORED_RESULT_REFERENCE_CHAR_LIMIT = 4_000;

export const DEFAULT_FILE_FIRST_CONFIG: FileFirstConfig = {
  offloadThreshold: 2000,
  previewHeadLines: 5,
  previewTailLines: 5,
  previewLineMaxChars: 1000,
  maxReferenceChars: DEFAULT_STORED_RESULT_REFERENCE_CHAR_LIMIT,
  write: async () => false,
};

export interface OffloadResult {
  /** The compact reference string to return to the LLM instead of the full output. */
  compactReference: string;
  /** The file path where the full output was stored. */
  filePath: string;
}

/**
 * Generate a head+tail preview of text content.
 */
export function generatePreview(
  text: string,
  headLines: number,
  tailLines: number,
  maxCharsPerLine: number,
): string {
  const lines = text.split('\n');
  const totalLines = lines.length;

  const truncLine = (line: string, lineNum: number): string => {
    const trimmed = truncateTextMiddle(line, maxCharsPerLine, '...');
    return `  ${lineNum}  ${trimmed}`;
  };

  if (totalLines <= headLines + tailLines) {
    return lines.map((line, i) => truncLine(line, i + 1)).join('\n');
  }

  const head = lines.slice(0, headLines).map((line, i) => truncLine(line, i + 1));
  const tail = lines
    .slice(totalLines - tailLines)
    .map((line, i) => truncLine(line, totalLines - tailLines + i + 1));
  const omitted = totalLines - headLines - tailLines;

  return [...head, `  ... [${omitted} lines truncated] ...`, ...tail].join('\n');
}

/**
 * Build the re-readable pointer that replaces a stored tool result: path,
 * head/tail preview of the stored (formatted) content, and re-read hint.
 * The leading "Tool result stored at:" is a compaction marker — keep it stable.
 * Returns null when even an intact pointer cannot fit a smaller, bounded reference.
 */
export function buildStoredResultReference(
  filePath: string,
  storedContent: string,
  preview: {
    headLines: number;
    tailLines: number;
    lineMaxChars: number;
    maxReferenceChars?: number;
    textViewPath?: string;
  },
): string | null {
  const limit = Math.max(
    0,
    Math.floor(
      Math.min(
        preview.maxReferenceChars ?? DEFAULT_STORED_RESULT_REFERENCE_CHAR_LIMIT,
        storedContent.length - 1,
      ),
    ) || 0,
  );
  const pointer = `Tool result stored at: ${filePath}`;
  if (pointer.length > limit) {
    return null;
  }

  let readHint = `\n\nFull content available at: ${filePath}. Search it first, then read relevant line ranges.`;
  if (preview.textViewPath) {
    const companionHint = `\nDecoded multiline text: ${preview.textViewPath}. Search and read this companion for page text; use the original JSON for other fields.`;
    if (pointer.length + readHint.length + companionHint.length <= limit) {
      readHint += companionHint;
    }
  }
  const lines = storedContent.split('\n').length;
  const header = `${pointer} (${storedContent.length.toLocaleString()} characters, ${lines.toLocaleString()} lines)\n\nPreview:\n`;
  const previewBudget = limit - header.length - readHint.length;
  const marker = '\n... [preview truncated] ...\n';
  if (previewBudget <= marker.length) {
    return pointer.length + readHint.length <= limit ? pointer + readHint : pointer;
  }
  const previewText = generatePreview(
    storedContent,
    preview.headLines,
    preview.tailLines,
    preview.lineMaxChars,
  );
  return header + truncateTextMiddle(previewText, previewBudget, marker) + readHint;
}

/**
 * Attempt to offload a tool result to file storage.
 *
 * Returns null if the result should stay inline (below threshold, tool
 * declares skipOffload, non-string output, unrepresentable reference, or write failure).
 *
 * Single-line JSON results are pretty-printed before storage so Grep,
 * viewRanges, and previews work per line. Long multiline JSON strings also get
 * an optional decoded-text companion; the original remains authoritative.
 * Large non-JSON outputs should be formatted as multi-line text by the tool itself.
 *
 * @param skipOffload - When true, skip offloading regardless of size.
 *   Sourced from `ToolModel.skipOffload` at the call site.
 */
export async function offloadToolResult(
  output: ToolOutput,
  toolCallId: string,
  config: FileFirstConfig,
  skipOffload: boolean,
  outputCharLimit = Number.POSITIVE_INFINITY,
): Promise<OffloadResult | null> {
  if (typeof output !== 'string') {
    return null;
  }
  if (skipOffload) {
    return null;
  }
  if (output.length <= Math.min(config.offloadThreshold, outputCharLimit)) {
    return null;
  }

  const storedContent = formatToolResultForStorage(output);

  const filePath = `tool-results/${toolCallId}.txt`;
  const preview = {
    headLines: config.previewHeadLines,
    tailLines: config.previewTailLines,
    lineMaxChars: config.previewLineMaxChars,
    maxReferenceChars: Math.min(
      config.maxReferenceChars ?? DEFAULT_STORED_RESULT_REFERENCE_CHAR_LIMIT,
      outputCharLimit,
      output.length - 1,
    ),
  };
  let compactReference = buildStoredResultReference(filePath, storedContent, preview);
  if (compactReference === null) {
    return null;
  }

  let writeSuccess: boolean;
  try {
    writeSuccess = await config.write(filePath, storedContent);
  } catch {
    writeSuccess = false;
  }
  if (!writeSuccess) {
    return null;
  }

  const textView = formatToolResultTextView(output);
  if (textView !== null) {
    const textPath = `tool-results/${toolCallId}.text.txt`;
    const written = await config.write(textPath, textView).catch(() => false);
    if (written) {
      compactReference =
        buildStoredResultReference(filePath, storedContent, {
          ...preview,
          textViewPath: textPath,
        }) ?? compactReference;
    }
  }

  return { compactReference, filePath };
}

/** Prepare fresh execution output once, reserving acknowledged references before inline text. */
export async function prepareToolOutput({
  output,
  toolCallId,
  toolName,
  config,
  skipOffload,
  outputCharLimit,
  signal,
}: {
  output: ToolOutput;
  toolCallId: string;
  toolName: string;
  config?: FileFirstConfig;
  skipOffload: boolean;
  outputCharLimit: number;
  signal?: AbortSignal;
}): Promise<ToolOutput> {
  const cap = (value: ToolOutput, limit = outputCharLimit) =>
    applyToolOutputCharLimit(value, limit, toolName);
  const capInline = (value: ToolOutput, limit = outputCharLimit): ToolOutput => {
    if (typeof value === 'string' || value.type !== 'multi-content') {
      return cap(value, limit);
    }
    const description = value.description === undefined ? undefined : cap(value.description, limit);
    const descriptionText = typeof description === 'string' ? description : undefined;
    let remaining = Math.max(0, limit - (descriptionText?.length ?? 0));
    const bounded = cap(
      { ...value, ...(descriptionText === undefined ? {} : { description: descriptionText }) },
      remaining,
    );
    if (typeof bounded === 'string' || bounded.type !== 'multi-content') {
      return bounded;
    }
    return {
      ...bounded,
      parts: bounded.parts.map((part) => {
        if (part.kind !== 'text') {
          return part;
        }
        const text = cap(part.text, remaining);
        if (typeof text !== 'string') {
          return part;
        }
        remaining -= text.length;
        return { ...part, text };
      }),
    };
  };
  if (!config || skipOffload || signal?.aborted) {
    return capInline(output);
  }
  const write = async (path: string, content: string): Promise<boolean> => {
    try {
      const written = await abortable(() => config.write(path, content), signal);
      signal?.throwIfAborted();
      return written;
    } catch (_error) {
      signal?.throwIfAborted();
      return false;
    }
  };
  let texts: Array<{ index: number; text: string }> = [];
  if (typeof output === 'string') {
    texts = [{ index: 0, text: output }];
  } else if (output.type === 'multi-content') {
    texts = output.parts.flatMap((part, index) =>
      part.kind === 'text' ? [{ index, text: part.text }] : [],
    );
  }
  const json = texts.filter(({ text }) => {
    const trimmed = text.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      return false;
    }
    try {
      JSON.parse(trimmed);
      return true;
    } catch {
      return false;
    }
  });
  if (typeof output === 'string' && json.length === 0) {
    const saved = await abortable(
      () => offloadToolResult(output, toolCallId, { ...config, write }, false, outputCharLimit),
      signal,
    );
    if (saved) {
      getAgentLogger().info('[AgentService] Tool result offloaded', {
        toolName,
        toolCallId,
        filePath: saved.filePath,
        originalLength: output.length,
      });
    }
    return cap(saved?.compactReference ?? output);
  }
  const smallJsonLength = json.reduce(
    (sum, item) => sum + (item.text.length <= config.offloadThreshold ? item.text.length : 0),
    0,
  );
  let position = typeof output === 'string' ? 0 : (output.description?.length ?? 0);
  const candidates = texts.flatMap((item) => {
    position += item.text.length;
    if (
      !json.includes(item) ||
      (item.text.length <= config.offloadThreshold &&
        smallJsonLength <= config.offloadThreshold &&
        position <= outputCharLimit)
    ) {
      return [];
    }
    const content = formatToolResultForStorage(item.text);
    const digest = createHash('sha256')
      .update('tool-result-json-v1\0')
      .update(content)
      .digest('hex');
    const path = `tool-results/documents/${digest}.json`;
    return [{ ...item, content, path, minimum: `Tool result stored at: ${path}`.length }];
  });
  let remaining = Math.max(
    0,
    Math.min(
      config.maxReferenceChars ?? DEFAULT_STORED_RESULT_REFERENCE_CHAR_LIMIT,
      outputCharLimit,
    ),
  );
  const selected = candidates.filter((item) => {
    if (item.minimum > remaining || item.minimum >= item.text.length) {
      return false;
    }
    remaining -= item.minimum;
    return true;
  });
  const references = new Map<number, string>();
  const allowances = new Map<number, number>();
  for (let index = 0; index < selected.length; index++) {
    const item = selected[index];
    const allowance = Math.min(
      item.text.length - 1,
      item.minimum + Math.floor(remaining / (selected.length - index)),
    );
    const preview = {
      headLines: config.previewHeadLines,
      tailLines: config.previewTailLines,
      lineMaxChars: config.previewLineMaxChars,
      maxReferenceChars: allowance,
    };
    const reference = buildStoredResultReference(item.path, item.content, preview);
    if (reference === null || !(await write(item.path, item.content))) {
      continue;
    }
    references.set(item.index, reference);
    allowances.set(item.index, allowance);
    getAgentLogger().info('[AgentService] Tool result offloaded', {
      toolName,
      toolCallId,
      filePath: item.path,
      originalLength: item.text.length,
    });
    remaining -= allowance - item.minimum;
  }
  for (const item of selected) {
    const reference = references.get(item.index);
    if (!reference) {
      continue;
    }
    const preview = {
      headLines: config.previewHeadLines,
      tailLines: config.previewTailLines,
      lineMaxChars: config.previewLineMaxChars,
      maxReferenceChars: allowances.get(item.index),
    };
    const textPath = item.path.replace(/\.json$/, '.text.txt');
    const withCompanion = buildStoredResultReference(item.path, item.content, {
      ...preview,
      textViewPath: textPath,
    });
    if (withCompanion?.includes(`Decoded multiline text: ${textPath}.`)) {
      const textView = formatToolResultTextView(item.text.trim());
      if (textView !== null && (await write(textPath, textView))) {
        references.set(item.index, withCompanion);
      }
    }
  }
  if (references.size === 0) {
    return capInline(output);
  }
  signal?.throwIfAborted();
  if (typeof output === 'string') {
    return references.get(0) ?? cap(output);
  }
  if (output.type !== 'multi-content') {
    return capInline(output);
  }
  let inlineRemaining =
    outputCharLimit - [...references.values()].reduce((sum, text) => sum + text.length, 0);
  const bound = (text: string): string => {
    const result = cap(text, inlineRemaining);
    const bounded = typeof result === 'string' ? result : '';
    inlineRemaining -= bounded.length;
    return bounded;
  };
  const description = output.description === undefined ? undefined : bound(output.description);
  return {
    ...output,
    ...(description === undefined ? {} : { description }),
    parts: output.parts.map((part, index) =>
      part.kind === 'text' ? { ...part, text: references.get(index) ?? bound(part.text) } : part,
    ),
  };
}
