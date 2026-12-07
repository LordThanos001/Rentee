import { z } from 'zod';

const viewRangeObjectSchema = z.object({
  startLine: z.number().int().min(1).optional().describe('Starting line number (1-based)'),
  endLine: z
    .number()
    .int()
    .optional()
    .describe('Ending line number (inclusive). Use -1 for end of file'),
});

// The [start, end] form matches the range format most models default to from
// training (e.g. the Anthropic text editor's `view_range`), so it is accepted
// as-is instead of bouncing the call on validation. Kept as a bounded array
// rather than z.tuple: tuples emit list-form `items`, which the Gemini proto
// rejects — failing the whole tool list, not just this tool.
const viewRangeSchema = z.union([viewRangeObjectSchema, z.array(z.number().int()).min(2).max(2)]);

export const readFilesSchema = z.object({
  reasoning: z
    .string()
    .describe(
      'The reasoning for reading these files. Provide point from plan that is related to reading files if exists.',
    ),
  paths: z.array(z.string()).describe('The paths to the files to read'),
  viewRanges: z
    .array(viewRangeSchema)
    .optional()
    .describe(
      'Optional line ranges for each path (same order as paths). Each range is {"startLine": 601, "endLine": 1200} or [601, 1200]. Without a range, returns a bounded preview of large files. Use narrow ranges to retrieve more.',
    ),
});
export type ReadFilesArgs = z.infer<typeof readFilesSchema>;
export type ViewRange = z.infer<typeof viewRangeObjectSchema>;

export const listDirectorySchema = z.object({
  cursor: z
    .string()
    .max(8192)
    .optional()
    .describe('Continue a paginated listing with its returned nextCursor and the same arguments.'),
  baseDir: z
    .string()
    .describe(
      'Directory to list. Use "" or "." for the project root, a subdirectory like "agent-dev-client/src", or a storage branch prefix like "tool-results/", "logs/", "files/".',
    ),
  depth: z
    .number()
    .optional()
    .describe(
      'Optional: Maximum depth to traverse. If not specified, will show the full tree. Use 1 for immediate children only, 2 for two levels deep, etc.',
    ),
  showAll: z
    .boolean()
    .optional()
    .describe(
      'Default false. Set true to include normally-hidden noise directories (node_modules, build, dist, .git, .next, .turbo, coverage, .DS_Store, .vscode, .idea). Only use when you specifically need to inspect a dependency or build artifact.',
    ),
});
export type ListDirectoryToolArgs = z.infer<typeof listDirectorySchema>;

export const grepSchema = z.object({
  pattern: z.string().describe('Regex pattern to search for (grep -e).'),
  path: z
    .string()
    .optional()
    .describe(
      'Scope search to a branch or path prefix, e.g. a branch root ("source/") or a subpath within it.',
    ),
  include: z.string().optional().describe('File glob filter (grep --include). Example: "*.ts"'),
  ignoreCase: z.boolean().optional().describe('Case-insensitive search (grep -i). Default: false.'),
  context: z
    .number()
    .optional()
    .describe('Lines of context around each match (grep -C). Default: 0.'),
  maxCount: z.number().optional().describe('Maximum matches to return (grep -m). Default: 100.'),
  filesOnly: z
    .boolean()
    .optional()
    .describe('Return only file paths containing matches (grep -l). Default: false.'),
});

export type GrepArgs = z.infer<typeof grepSchema>;
