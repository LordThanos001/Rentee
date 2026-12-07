/**
 * Default file-read limits. Return content rather than offloading a read back
 * into another file; explicit ranges retain access to every original line.
 */
export const DEFAULT_FILE_LINE_CAP = 600;
export const DEFAULT_FILE_CHAR_CAP = 15_000;

export type CappedFileResult = {
  content: string;
  capped: boolean;
  totalLines: number;
  returnedLines: number;
};

/** Bound an unranged read without changing stored content or source line numbers. */
export function capFileContent(
  content: string,
  lineCap = DEFAULT_FILE_LINE_CAP,
  charCap = DEFAULT_FILE_CHAR_CAP,
): CappedFileResult {
  const lines = content.split('\n');
  const totalLines = lines.length;
  if (totalLines <= lineCap && content.length <= charCap) {
    return { content, capped: false, totalLines, returnedLines: totalLines };
  }

  let returnedLines = 0;
  let length = 0;
  for (const line of lines.slice(0, lineCap)) {
    const nextLength = length + line.length + (returnedLines > 0 ? 1 : 0);
    if (nextLength > charCap) {
      break;
    }
    length = nextLength;
    returnedLines += 1;
  }

  let excerpt = lines.slice(0, returnedLines).join('\n');
  let continuation = `Read from line ${returnedLines + 1} with an explicit line range.`;
  if (returnedLines === 0) {
    excerpt = lines[0].slice(0, charCap);
    if (/[\uD800-\uDBFF]$/.test(excerpt)) {
      excerpt = excerpt.slice(0, -1);
    }
    returnedLines = 1;
    continuation = 'Line 1 is only a preview; request line 1 explicitly to read it in full.';
  }
  const capped = `${excerpt}\n\n... [Read limited; file has ${totalLines} lines. ${continuation} Ranges bypass preview limits; [1, -1] reads the whole file.]`;
  return { content: capped, capped: true, totalLines, returnedLines };
}
