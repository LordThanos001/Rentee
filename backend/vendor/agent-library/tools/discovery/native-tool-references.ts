/** Claude model generations with native deferred definitions and tool_reference results.
 * Transport eligibility is checked by each host against its resolved SDK protocol.
 * @see https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool#model-compatibility
 */
export function supportsClaudeToolReferences(modelId: string): boolean {
  const name = modelId.replace(/^(global|us|eu|apac)\.anthropic\./, '');
  return /^claude-(?:(?:sonnet|opus|haiku)-(?:5(?:[.-]|$)|4-(?:5|6|7|8)(?:[.-]|$))|(?:fable|mythos)-5(?:[.-]|$))/.test(
    name,
  );
}
