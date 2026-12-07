import { createHash } from 'node:crypto';
import type {
  ReadFilesArgs,
  ViewRange,
  ListDirectoryToolArgs,
  GrepArgs,
} from './file-read.definitions.ts';
import type { AgentStorage } from '../storage/agent-storage.ts';
import type { StorageReadOptions } from '../storage/types.ts';
import type { SearchResponse, SearchResult, SearchFileResult } from '../storage/types.ts';
import { listDirRelativePaths } from '../storage/storage-tree.ts';
import { capFileContent } from './file-line-cap.ts';
import { isRecord } from '../util/type-guards.ts';
import { StorageFileNotFoundError, StorageInventoryLimitError } from '../storage/types.ts';
import {
  type DirectoryTreeNode,
  buildTreeFromRelativeFileList,
  filterStructure,
  pruneNoiseDirs,
  structureToText,
} from '../util/directory-tree.ts';

/** Consumers select budgets; platform identity and policy never enter library read operations. */
export type FileReadContext<Metadata = never> = {
  storage: Pick<
    AgentStorage,
    | 'listFiles'
    | 'search'
    | 'resolvePath'
    | 'getDefaultAdapterName'
    | 'getRoutingPrefix'
    | 'getAdapterNames'
  > & {
    /** Optional metadata travels with the exact bytes read, including duplicate paths. */
    readFile(
      path: string,
      options?: StorageReadOptions,
    ): Promise<
      | Buffer
      | {
          content: Buffer;
          metadata: Metadata;
        }
    >;
  };
  signal?: AbortSignal;
  limits: {
    maxFileBytes?: number;
    maxReturnedBytes?: number;
    directoryPageSize?: number;
    cursorScope?: string;
  };
};
export type ReadFilesResult<Metadata = never> = {
  output: string;
  files: FileResultEntry<Metadata>[];
};
export type ListDirectoryResult = {
  output: string;
  baseDir: string;
  structure?: DirectoryTreeNode;
  depth?: number;
  showAll?: boolean;
  nextCursor?: string;
  error?: string;
};
export type GrepResult = SearchResponse & { output: string };

export async function readFiles<Metadata = never>(
  input: ReadFilesArgs,
  context: FileReadContext<Metadata>,
): Promise<ReadFilesResult<Metadata>> {
  const paths = input.paths || [];
  if (!paths.length) {
    return { output: 'Read files tool called without paths', files: [] };
  }
  const buffers =
    context.limits.maxFileBytes === undefined
      ? await Promise.all(paths.map((path) => context.storage.readFile(path)))
      : undefined;
  const files: FileResultEntry<Metadata>[] = [];
  let returnedBytes = 0;
  for (const filePath of paths) {
    context.signal?.throwIfAborted();
    const read = buffers
      ? buffers[files.length]
      : await context.storage.readFile(filePath).catch((error) => {
          if (error instanceof StorageFileNotFoundError) {
            return null;
          }
          throw error;
        });
    if (!read) {
      files.push({ filePath, error: `The file does not exist: ${filePath}` });
      continue;
    }
    const buffer = Buffer.isBuffer(read) ? read : read.content;
    const metadata = Buffer.isBuffer(read) ? {} : { metadata: read.metadata };
    if (context.limits.maxFileBytes !== undefined && buffer.length > context.limits.maxFileBytes) {
      files.push({ filePath, error: 'File exceeds the permitted read size.' });
      continue;
    }
    const result = readTextEntry(filePath, buffer, input.viewRanges?.[files.length]);
    const bytes = Buffer.byteLength(result.content);
    if (
      context.limits.maxReturnedBytes !== undefined &&
      returnedBytes + bytes > context.limits.maxReturnedBytes
    ) {
      files.push({
        filePath,
        error: 'Returned content limit reached. Request fewer files or a narrower line range.',
      });
    } else {
      returnedBytes += bytes;
      files.push({ ...result, ...metadata });
    }
  }
  return { output: formatFilesOutput(files), files };
}

export async function listDirectory(
  input: ListDirectoryToolArgs,
  context: FileReadContext<unknown>,
): Promise<ListDirectoryResult> {
  context.signal?.throwIfAborted();
  const { baseDir, depth } = input;
  const failure = (error: string): ListDirectoryResult => ({ output: error, baseDir, error });
  if (typeof baseDir !== 'string') {
    return failure('baseDir is required and must be a string');
  }
  if (depth !== undefined && (typeof depth !== 'number' || depth < 1)) {
    return failure('depth must be a positive number if provided');
  }
  const { subPath, relativePaths } = await listDirRelativePaths(context.storage, baseDir);
  if (!relativePaths.length) {
    return failure(`No files found under: ${baseDir}`);
  }
  const filtered = filterStructure(
    buildTreeFromRelativeFileList(relativePaths, '.'),
    subPath,
    depth,
  );
  if (!filtered) {
    return failure(`Directory not found: ${baseDir}`);
  }
  const showAll = input.showAll ?? false;
  let tree = showAll ? filtered : pruneNoiseDirs(filtered);
  const remainingTop = new Set((tree.children ?? []).map((child) => child.name));
  const removed = (filtered.children ?? [])
    .map((child) => child.name)
    .filter((name) => !remainingTop.has(name));
  const hiddenHint = removed.length
    ? `\n\n(Hidden at this level: ${removed.join(', ')}. Pass showAll:true to include, or use baseDir to descend into one.)`
    : '';
  let nextCursor: string | undefined;
  if (context.limits.directoryPageSize !== undefined) {
    const paths: string[] = [];
    const directories = new Set<string>();
    const collect = (node: DirectoryTreeNode, parent: string) => {
      for (const child of node.children ?? []) {
        const path = parent ? `${parent}/${child.name}` : child.name;
        paths.push(path);
        if (child.children) directories.add(path);
        collect(child, path);
      }
    };
    collect(tree, '');
    paths.sort();
    const scope = createHash('sha256')
      .update(
        JSON.stringify([
          context.limits.cursorScope,
          subPath,
          depth,
          showAll,
          relativePaths.slice().sort(),
        ]),
      )
      .digest('hex');
    let offset = 0;
    if (input.cursor) {
      let cursor: unknown;
      try {
        cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'));
      } catch {
        throw new Error('Invalid directory cursor');
      }
      if (
        !isRecord(cursor) ||
        cursor.scope !== scope ||
        typeof cursor.offset !== 'number' ||
        !Number.isInteger(cursor.offset) ||
        cursor.offset < 0 ||
        cursor.offset >= paths.length
      ) {
        throw new Error('Invalid or stale directory cursor');
      }
      offset = cursor.offset;
    }
    // Repeated ancestors are visible entries too; a continuation must obey the same page budget.
    const included = new Set<string>();
    let end = offset;
    while (end < paths.length) {
      const parts = paths[end].split('/');
      const ancestors = parts.map((_part, index) => parts.slice(0, index + 1).join('/'));
      const additional = ancestors.filter((path) => !included.has(path));
      if (included.size + additional.length > context.limits.directoryPageSize) break;
      for (const path of additional) included.add(path);
      end++;
    }
    if (end === offset) throw new StorageInventoryLimitError();
    tree = buildTreeFromRelativeFileList(paths.slice(offset, end), tree.name);
    const preserveDirectories = (node: DirectoryTreeNode, parent: string) => {
      for (const child of node.children ?? []) {
        const path = parent ? `${parent}/${child.name}` : child.name;
        if (directories.has(path)) child.children ??= [];
        preserveDirectories(child, path);
      }
    };
    preserveDirectories(tree, '');
    if (end < paths.length) {
      nextCursor = Buffer.from(JSON.stringify({ scope, offset: end })).toString('base64url');
    }
  } else if (input.cursor) {
    throw new Error('Directory continuation is unavailable for this storage view');
  }
  const output = `Directory listing for "${baseDir}"${depth ? ` (depth: ${depth})` : ''}:\n\n${structureToText(tree)}${hiddenHint}${nextCursor ? '\n\nMore entries are available; continue with nextCursor.' : ''}`;
  return {
    output,
    baseDir,
    structure: tree,
    depth,
    showAll,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

export async function grepFiles(
  input: GrepArgs,
  context: FileReadContext<unknown>,
): Promise<GrepResult> {
  const { pattern, path, include, ignoreCase, context: lines, maxCount, filesOnly } = input;
  context.signal?.throwIfAborted();
  const response = await context.storage.search(pattern, {
    path,
    include,
    ignoreCase,
    context: lines,
    maxResults: maxCount ?? 100,
    filesOnly,
    abortSignal: context.signal,
  });
  context.signal?.throwIfAborted();
  let { results } = response;
  const { coverage } = response;
  if (context.limits.maxReturnedBytes !== undefined) {
    let size = 0;
    const bounded: Array<SearchResult | SearchFileResult> = [];
    for (const result of results) {
      const cost = Buffer.byteLength(filesOnly ? result.file : formatGroupedMatches([result]));
      if (size + cost > Math.min(50_000, context.limits.maxReturnedBytes)) {
        coverage.status = 'partial';
        coverage.reasons.push('output-limit');
        break;
      }
      size += cost;
      bounded.push(result);
    }
    results = bounded;
  }
  let note =
    coverage.status === 'complete'
      ? ''
      : `\nSearch coverage: ${coverage.status} (${coverage.reasons.join(', ')}). This is not a complete negative search.${coverage.nextPaths.length ? ` Read or narrow to: ${coverage.nextPaths.join(', ')}.` : ' Narrow the scope or read the manifest directly.'}`;
  if (!results.length) {
    return {
      results,
      coverage,
      output: `No matches found for pattern "${pattern}"${buildScopeDescription(path)}.${note}`,
    };
  }
  let output = filesOnly
    ? results.map((result) => result.file).join('\n')
    : formatGroupedMatches(results);
  if (output.length > 50_000) {
    output =
      output.slice(0, 50_000) +
      '\n\n--- Output truncated. Use a more specific path or pattern to narrow results. ---';
    coverage.status = 'partial';
    coverage.reasons.push('output-limit');
    note = '\nSearch coverage: partial (output-limit). Narrow the scope for complete results.';
  }
  return { results, coverage, output: output + note };
}

function normalizeViewRange(
  range: NonNullable<ReadFilesArgs['viewRanges']>[number] | undefined,
): ViewRange | undefined {
  if (Array.isArray(range)) {
    return { startLine: range[0], endLine: range[1] };
  }
  return range;
}

type TextFileEntry = {
  filePath: string;
  content: string;
  viewRange?: { startLine: number; endLine: number; totalLines: number };
};

export type FileResultEntry<Metadata = never> =
  | { filePath: string; error: string }
  | (TextFileEntry & { metadata?: Metadata });

/** Decodes one file as UTF-8 and returns the requested line range, or a bounded preview. */
export function readTextEntry(
  filePath: string,
  buffer: Buffer,
  range: NonNullable<ReadFilesArgs['viewRanges']>[number] | undefined,
): TextFileEntry {
  const content = buffer.toString('utf8');
  const viewRange = normalizeViewRange(range);
  if (!viewRange || (!viewRange.startLine && !viewRange.endLine)) {
    const cap = capFileContent(content);
    if (!cap.capped) {
      return { filePath, content };
    }
    return {
      filePath,
      content: cap.content,
      viewRange: { startLine: 1, endLine: cap.returnedLines, totalLines: cap.totalLines },
    };
  }
  const lines = content.split('\n');
  const totalLines = lines.length;
  const start = Math.max(1, viewRange.startLine ?? 1);
  const endRaw = viewRange.endLine ?? totalLines;
  const end = endRaw === -1 ? totalLines : Math.min(totalLines, endRaw);
  const safeStart = Math.max(1, Math.min(start, totalLines === 0 ? 1 : totalLines));
  const safeEnd = Math.max(safeStart, Math.min(end, totalLines));
  return {
    filePath,
    content: lines.slice(safeStart - 1, safeEnd).join('\n'),
    viewRange: { startLine: safeStart, endLine: safeEnd, totalLines },
  };
}

/** Format file results as human-readable text with section headers. */
export function formatFilesOutput(results: FileResultEntry<unknown>[]): string {
  const parts: string[] = [];

  for (const result of results) {
    if ('error' in result) {
      parts.push(`=== ${result.filePath} ===\nError: ${result.error}`);
      continue;
    }

    const header =
      result.viewRange != null
        ? `=== ${result.filePath} (lines ${result.viewRange.startLine}-${result.viewRange.endLine} of ${result.viewRange.totalLines}) ===`
        : `=== ${result.filePath} (${result.content.split('\n').length} lines) ===`;

    parts.push(`${header}\n${result.content}`);
  }

  return parts.join('\n\n');
}

/**
 * Group matches by file so each path is printed once as a header, with its
 * matching lines beneath as `  <line>: <content>`. Avoids repeating the full
 * path on every match line. Context lines (grep -C) carry content only — no line
 * numbers — so they render indented under their match without the path.
 */
export function formatGroupedMatches(results: (SearchResult | SearchFileResult)[]): string {
  const byFile = new Map<string, SearchResult[]>();
  for (const r of results) {
    if (!('line' in r)) {
      continue;
    }
    const matches = byFile.get(r.file) ?? [];
    matches.push(r);
    byFile.set(r.file, matches);
  }

  const blocks: string[] = [];
  for (const [file, matches] of byFile) {
    const lines: string[] = [`${file}:`];
    for (const m of matches) {
      for (const before of m.context?.before ?? []) {
        lines.push(`  ${before}`);
      }
      lines.push(`  ${m.line}: ${m.content}`);
      for (const after of m.context?.after ?? []) {
        lines.push(`  ${after}`);
      }
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}

function buildScopeDescription(path: string | undefined): string {
  if (!path) {
    return '';
  }
  return ` in "${path}"`;
}
