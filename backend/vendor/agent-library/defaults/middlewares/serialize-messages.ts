import type { LanguageModelV3Message } from '@ai-sdk/provider';
import {
  getAgentplaceMetadata,
  getTextContent,
  getReasoningContent,
  getToolCalls,
  getToolResults,
  getToolResultString,
  isSystemAuthored,
} from '../../kernel/utils/message-parts.ts';

const MAX_CHARS = 2000;

function truncate(text: string, limit = MAX_CHARS): string {
  return text.length > limit ? `${text.slice(0, limit)}... [truncated]` : text;
}

/**
 * Serializes messages into human-readable text for the LLM summarizer.
 * Uses extractors from message-parts.ts — no direct access to msg.content parts.
 */
export function serializeMessagesForSummary(messages: LanguageModelV3Message[]): string {
  const lines: string[] = [];

  for (const msg of messages) {
    switch (msg.role) {
      case 'user': {
        const text = getTextContent(msg);
        if (text) {
          lines.push(`[User] ${text}`);
        }
        break;
      }
      case 'assistant': {
        const thinking = getReasoningContent(msg);
        if (thinking) {
          lines.push(`[Assistant thinking] ${truncate(thinking)}`);
        }
        const text = getTextContent(msg);
        if (text) {
          lines.push(`[Assistant] ${text}`);
        }
        for (const call of getToolCalls(msg)) {
          const inputStr = JSON.stringify(call.input ?? {});
          lines.push(`[Tool call: ${call.toolName}] ${truncate(inputStr, 500)}`);
        }
        break;
      }
      case 'tool': {
        for (const result of getToolResults(msg)) {
          const outputStr = getToolResultString(result.output);
          lines.push(`[Tool result] ${truncate(outputStr ?? '(binary)')}`);
        }
        break;
      }
    }
  }

  return lines.join('\n');
}

/**
 * Serialize messages for the compaction summarizer with narrative focus.
 * Tool results are replaced with short labels (the summarizer needs the
 * conversation flow, not the data). Reasoning is heavily truncated. A user-role message the host
 * wrote (a steer is the owner's; continuation feedback, voice context or an earlier summary is not)
 * is labelled a system note, so the summarizer never reads it as an owner instruction.
 */
export function serializeMessagesForNarrative(messages: LanguageModelV3Message[]): string {
  const entries: {
    text: string;
    category: 'owner' | 'system' | 'assistant' | 'tool';
    error: boolean;
  }[] = [];
  const excerpt = (text: string, limit = 2_000) => {
    const points = Array.from(text);
    if (points.length <= limit) {
      return text;
    }
    const head = Math.floor(limit * 0.7);
    return `${points.slice(0, head).join('')}\n[excerpt omitted]\n${points.slice(-(limit - head)).join('')}`;
  };
  for (const msg of messages) {
    const metadata = msg.providerOptions?.agentplace;
    const mid = typeof metadata?.mid === 'string' ? metadata.mid : 'unassigned';
    if (msg.role === 'user' && isSystemAuthored(msg)) {
      const text = getTextContent(msg);
      const type = getAgentplaceMetadata(msg)?.type;
      const label = typeof type === 'string' ? `[System note: ${type}]` : '[System note]';
      if (text) {
        entries.push({
          text: `${label} ${excerpt(text)} (mid=${mid})`,
          category: 'system',
          error: false,
        });
      }
    } else if (msg.role === 'user') {
      const text = getTextContent(msg);
      if (text) {
        entries.push({ text: `[User] ${text} (mid=${mid})`, category: 'owner', error: false });
      }
    } else if (msg.role === 'assistant') {
      const reasoning = getReasoningContent(msg);
      if (reasoning) {
        entries.push({
          text: `[Assistant thinking mid=${mid}] ${excerpt(reasoning, 200)}`,
          category: 'assistant',
          error: false,
        });
      }
      const text = getTextContent(msg);
      if (text) {
        entries.push({
          text: `[Assistant] ${excerpt(text)} (mid=${mid})`,
          category: 'assistant',
          error: false,
        });
      }
      for (const call of getToolCalls(msg)) {
        entries.push({
          text: `[Tool call: ${call.toolName}] ${excerpt(JSON.stringify(call.input ?? {}), 500)} (mid=${mid})`,
          category: 'assistant',
          error: false,
        });
      }
    } else if (msg.role === 'tool') {
      let index = 0;
      for (const result of getToolResults(msg)) {
        const output = getToolResultString(result.output);
        entries.push({
          text: `[Tool result: ${result.toolName} mid=${mid} part=${index++} type=${result.output.type}] ${excerpt(output ?? '(binary; see canonical archive)')}`,
          category: 'tool',
          error: result.output.type === 'error-text' || result.output.type === 'error-json',
        });
      }
    }
  }
  const kept = new Set<number>();
  const budgets = { system: 16_000, assistant: 32_000, tool: 32_000 };
  const order = entries
    .map((entry, i) => ({ ...entry, i }))
    .sort((a, b) => Number(b.error) - Number(a.error) || b.i - a.i);
  for (const entry of order) {
    if (entry.category === 'owner') {
      kept.add(entry.i);
      continue;
    }
    const size = Array.from(entry.text).length + 1;
    if (size <= budgets[entry.category]) {
      kept.add(entry.i);
      budgets[entry.category] -= size;
    }
  }
  const lines = entries.filter((_, i) => kept.has(i)).map((entry) => entry.text);
  if (kept.size < entries.length) {
    lines.push(
      `[Evidence omitted: ${entries.length - kept.size} entries; consult the canonical archive for detail.]`,
    );
  }
  return lines.join('\n');
}
