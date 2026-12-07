/**
 * Returns the anthropic-beta header value for a given model.
 * Opus 4.7+, Opus 5 and Fable 5 support extended thinking and fine-grained tool
 * streaming natively — no beta headers needed. Sending interleaved-thinking beta causes
 * Bedrock to produce interleaved thinking+toolUse patterns that its own Converse API rejects.
 * An empty string means the request should carry no `anthropic-beta` header.
 * See: https://platform.claude.com/docs/en/about-claude/models/migration-guide
 */
export function getAnthropicBetaHeaders(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (
    lower.includes('opus-5') ||
    lower.includes('opus-4-8') ||
    lower.includes('opus-4-7') ||
    lower.includes('fable-5')
  ) {
    return '';
  }
  if (lower.includes('opus-4-6')) {
    return 'fine-grained-tool-streaming-2025-05-14';
  }
  return 'interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14';
}
