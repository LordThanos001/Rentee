/**
 * Per-vendor FALLBACK for {@link excludedMessageTypesFor} — not the policy itself.
 *
 * Read it as "what a model gets when it says nothing about its own transport". Whether reasoning
 * can be replayed is a transport property, so a model may override this with its own
 * `reasoningReplay` flag.
 *
 * Provenance differs per entry and is worth knowing before changing one:
 * - `anthropic` — verified: thinking blocks are required during tool use, never strip.
 * - `google` — deliberate: continuity rides on the tool-call's thought signature, which is not a
 *   reasoning part, so stripping reasoning does not break it.
 * - `openai` — correct for direct-OpenAI; models on transports that can replay override it.
 * - `xai`, `z-ai` — inherited defaults, never verified against those transports.
 */
export const VENDOR_EXCLUDED_MESSAGE_TYPES = {
  anthropic: [],
  openai: ['reasoning'],
  google: ['reasoning'],
  xai: ['reasoning'],
  'z-ai': ['reasoning'],
} satisfies Record<string, string[]>;

/**
 * Content-part types to strip from the view sent to a model of `vendor`.
 *
 * Resolves the vendor's entry in {@link VENDOR_EXCLUDED_MESSAGE_TYPES}; an unknown vendor strips
 * nothing. A model whose transport replays reasoning (`reasoningReplay`) keeps its reasoning
 * parts, so `'reasoning'` is removed from the exclusion.
 *
 * @example
 * excludedMessageTypesFor('openai', false); // ['reasoning'] — direct OpenAI
 * excludedMessageTypesFor('openai', true); // [] — an OpenAI model on a replaying transport
 */
export function excludedMessageTypesFor(vendor: string, reasoningReplay: boolean): string[] {
  const table: Record<string, string[]> = VENDOR_EXCLUDED_MESSAGE_TYPES;
  const excluded = Object.hasOwn(table, vendor) ? table[vendor] : [];
  if (!reasoningReplay) {
    return [...excluded];
  }
  return excluded.filter((type) => type !== 'reasoning');
}
