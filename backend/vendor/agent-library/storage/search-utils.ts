import { matchesGlob } from 'node:path';
import type {
  SearchOptions,
  SearchResult,
  SearchFileResult,
  SearchResponse,
  SearchCoverage,
} from './types.ts';

const DEFAULT_TRUNCATE_WINDOW = 400;
const TRUNCATED_SUFFIX = ' [line truncated]';

/** Budgets for in-process search over remote adapters (list + read + textSearch). */
export const SEARCH_MAX_FILES = 200;
export const SEARCH_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Bound a matched line to a window around the first match so a single long
 * line (e.g. a serialized tool output) can never dump kilobytes into results.
 * Keep most of the budget after the match because serialized diagnostics put
 * stack frames and causal context there.
 */
export function truncateMatchContent(
  content: string,
  pattern: string,
  opts?: { window?: number },
): string {
  const window = opts?.window ?? DEFAULT_TRUNCATE_WINDOW;
  if (content.length <= window) {
    return content;
  }
  let matchIndex = 0;
  try {
    const index = content.search(new RegExp(pattern));
    if (index >= 0) {
      matchIndex = index;
    }
  } catch {
    // invalid regex for search(): keep the head window
  }
  const contextBeforeMatch = Math.floor(window / 4);
  const start = Math.max(0, matchIndex - contextBeforeMatch);
  const end = Math.min(content.length, start + window);
  const head = start > 0 ? '…' : '';
  return `${head}${content.slice(start, end)}…${TRUNCATED_SUFFIX}`;
}

/**
 * In-process regex search over a map of file contents.
 * Shared by InMemoryAdapter, ToolResultsAdapter, and other adapters
 * that hold content in memory.
 */
export function textSearch(
  files: ReadonlyMap<string, string>,
  pattern: string,
  options?: SearchOptions,
): SearchResult[] | SearchFileResult[] {
  const regex = new RegExp(pattern, options?.ignoreCase ? 'gi' : 'g');
  const contextLines = options?.context ?? 0;
  const results: SearchResult[] = [];
  const fileResults: SearchFileResult[] = [];

  for (const [filePath, content] of files) {
    if (options?.path && !filePath.startsWith(options.path)) {
      continue;
    }

    const lines = content.split('\n');
    let fileMatched = false;

    for (let i = 0; i < lines.length; i++) {
      // Reset regex state for each line (important for 'g' flag)
      regex.lastIndex = 0;
      if (!regex.test(lines[i])) {
        continue;
      }

      if (options?.filesOnly) {
        if (!fileMatched) {
          fileResults.push({ file: filePath });
          fileMatched = true;
        }
        continue;
      }

      const boundLine = (line: string) => truncateMatchContent(line, pattern);
      const before =
        contextLines > 0 ? lines.slice(Math.max(0, i - contextLines), i).map(boundLine) : undefined;
      const after =
        contextLines > 0 ? lines.slice(i + 1, i + 1 + contextLines).map(boundLine) : undefined;

      results.push({
        file: filePath,
        line: i + 1,
        content: truncateMatchContent(lines[i], pattern),
        ...(before || after ? { context: { before: before ?? [], after: after ?? [] } } : {}),
      });

      if (options?.maxResults && results.length >= options.maxResults) {
        return results;
      }
    }
  }

  return options?.filesOnly ? fileResults : results;
}

export function searchResponse(
  results: (SearchResult | SearchFileResult)[],
  coverage: Partial<SearchCoverage> = {},
  maxResults?: number,
): SearchResponse {
  const capped = maxResults != null && results.length > maxResults;
  const reasons = [...new Set([...(coverage.reasons ?? []), ...(capped ? ['result-limit'] : [])])];
  const next = coverage.nextPaths ?? [];
  let status: SearchCoverage['status'] = 'complete';
  if (coverage.status === 'failed') {
    status = 'failed';
  } else if (reasons.length || coverage.status === 'partial') {
    status = 'partial';
  }
  return {
    results: maxResults == null ? results : results.slice(0, maxResults),
    coverage: {
      status,
      reasons,
      searchedFiles: coverage.searchedFiles ?? null,
      eligibleFiles: coverage.eligibleFiles ?? null,
      nextPaths: next.slice(0, 20),
      remainingPaths: (coverage.remainingPaths ?? 0) + Math.max(0, next.length - 20),
    },
  };
}

export function searchPathMatches(file: string, options?: SearchOptions): boolean {
  const scope = options?.path?.replace(/\/$/, '');
  return (
    (!scope || file === scope || file.startsWith(`${scope}/`) || matchesGlob(file, scope)) &&
    (!options?.include ||
      matchesGlob(file, options.include) ||
      matchesGlob(file.split('/').at(-1) ?? file, options.include))
  );
}

/** Reuse the line matcher while recording which files were actually visited. */
export function searchTextFiles(
  files: ReadonlyMap<string, string>,
  pattern: string,
  options?: SearchOptions,
  coverage: Partial<SearchCoverage> = {},
): SearchResponse {
  const eligible = [...files].filter(([file]) => searchPathMatches(file, options));
  const results: (SearchResult | SearchFileResult)[] = [];
  let scanned = 0;
  for (const [file, content] of eligible) {
    options?.abortSignal?.throwIfAborted();
    results.push(
      ...textSearch(new Map([[file, content]]), pattern, {
        ...options,
        path: undefined,
        maxResults:
          options?.maxResults == null ? undefined : options.maxResults + 1 - results.length,
      }),
    );
    scanned++;
    if (options?.maxResults != null && results.length > options.maxResults) {
      break;
    }
  }
  return searchResponse(
    results,
    {
      searchedFiles: scanned,
      eligibleFiles: eligible.length,
      ...coverage,
      nextPaths: [...(coverage.nextPaths ?? []), ...eligible.slice(scanned).map(([file]) => file)],
    },
    options?.maxResults,
  );
}
