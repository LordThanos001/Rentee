/**
 * Keep both ends of text within a UTF-16 character budget, including the marker.
 * Use for bounded model-visible excerpts; never split a surrogate pair at a cut.
 */
export function truncateTextMiddle(text: string, maxChars: number, marker: string): string {
  const limit = Math.max(0, Math.floor(maxChars) || 0);
  if (text.length <= limit) {
    return text;
  }
  if (marker.length >= limit) {
    return takeHead(marker, limit);
  }
  const remaining = limit - marker.length;
  return (
    takeHead(text, Math.ceil(remaining / 2)) + marker + takeTail(text, Math.floor(remaining / 2))
  );
}

function splitsPair(text: string, index: number): boolean {
  const left = text.charCodeAt(index - 1);
  const right = text.charCodeAt(index);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

function takeHead(text: string, length: number): string {
  const end = splitsPair(text, length) ? length - 1 : length;
  return text.slice(0, end);
}

function takeTail(text: string, length: number): string {
  const start = text.length - length;
  return text.slice(splitsPair(text, start) ? start + 1 : start);
}
