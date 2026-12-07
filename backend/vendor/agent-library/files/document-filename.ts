export type DocumentExtension =
  | 'pdf'
  | 'csv'
  | 'doc'
  | 'docx'
  | 'xls'
  | 'xlsx'
  | 'html'
  | 'txt'
  | 'md';

/** Known native document formats; this identifies filenames, not model capabilities. */
export function documentExtension(mediaType: string): DocumentExtension | undefined {
  switch (mediaType) {
    case 'application/pdf':
      return 'pdf';
    case 'text/csv':
      return 'csv';
    case 'application/msword':
      return 'doc';
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return 'docx';
    case 'application/vnd.ms-excel':
      return 'xls';
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return 'xlsx';
    case 'text/html':
      return 'html';
    case 'text/plain':
      return 'txt';
    case 'text/markdown':
      return 'md';
    default:
      return undefined;
  }
}

/**
 * Gives an encoded document a matching filename without imposing provider label
 * rules. Use at native-file construction and when projecting retained history.
 * Original upload metadata is retained by the caller.
 */
export function normalizeDocumentFilename(
  filename: string | undefined,
  extension: DocumentExtension,
): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: filenames cannot carry ASCII controls
  const cleaned = (filename ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  const suffixes = new RegExp(`(?:\\.${extension}\\s*)+$`, 'i');
  const basename = cleaned.replace(suffixes, '').trim();
  return `${basename || 'document'}.${extension}`;
}
