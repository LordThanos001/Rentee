import type { LanguageModelV3Message } from '@ai-sdk/provider';
import { hasAgentplaceType, getTextContent } from '../../kernel/utils/message-parts.ts';

/** Keeps large transcript inputs from eliciting tool calls or more transcript instead of a summary. */
const NO_TOOLS_GUARD = `CRITICAL: This is a summarization-only request. DO NOT call any tools or functions. DO NOT continue the conversation. Respond with the structured summary as plain text only.`;

// Adapted from OpenCode's compaction template at 133b1ebfafc3ae040b9b23ff3fcad49e273c9cf9.
const SUMMARY_TEMPLATE = `## Objective
What the user is trying to accomplish, including unresolved requests.

## Requirements
Constraints, preferences and explicit owner instructions that still apply.

## Decisions
Accepted choices and the reasons needed to continue correctly.

## Work State
### Completed
Confirmed outcomes, with verification evidence and limits.
### Active
Current work and attempts that have not yet been confirmed.
### Blocked
Missing input, failed checks or external conditions preventing progress.

## Next Move
The immediate next action supported by the conversation, or pending owner input.

## Relevant Files
At most 15 exact paths, with the useful role or change for each.

## Important Context
Facts, commands, identifiers and references needed to resume.`;

export const SUMMARY_HEADINGS = SUMMARY_TEMPLATE.split('\n').filter((line) =>
  line.startsWith('##'),
);

const FORMAT = `Use this template. Omit sections that do not apply. Use concise bullets and preserve exact paths, commands, identifiers and error messages. Preserve unresolved user requests and workflow state, including branch/commit state when relevant. Distinguish confirmed results, failed attempts and intentions. Do not invent facts behind unread references or infer new requirements from missing evidence. Current instructions remain the policy authority; do not duplicate them as historical state. Do not mention the summarization process.

${SUMMARY_TEMPLATE}`;

export const INITIAL_SUMMARY_PROMPT = `${NO_TOOLS_GUARD}
Summarize the supplied conversation as a checkpoint for another LLM to continue.

${FORMAT}`;

export const UPDATE_SUMMARY_PROMPT = `${NO_TOOLS_GUARD}
The supplied input contains an existing summary in <previous-summary> tags followed by new conversation messages. Merge them into one current checkpoint. Reconcile older information with newer explicit owner decisions, update completed and active work, and remove superseded details. Do not repeat or continue the transcript.

${FORMAT}`;

export const MIRRORED_SUMMARY_PROMPT = `${NO_TOOLS_GUARD}
Summarize the entire conversation preceding this instruction as a current checkpoint for another LLM to continue. Include the recent conversation as well as any earlier checkpoint. Newer explicit owner decisions supersede older summary details. Return only the checkpoint text.

${FORMAT}`;

// =============================================================================
// Shared extraction utility
// =============================================================================

/**
 * Walk conversation history and return the text of the first
 * `compaction-summary` message, or `null` if none exists.
 *
 * Works with both `LanguageModelV3Message` and `ModelMessage` — the two
 * are structurally compatible for the fields we inspect.
 */
export function extractCompactionSummary(history: unknown[]): string | null {
  for (const msg of history) {
    if (hasAgentplaceType(msg as LanguageModelV3Message, 'compaction-summary')) {
      const text = getTextContent(msg as LanguageModelV3Message);
      return text || null;
    }
  }
  return null;
}
