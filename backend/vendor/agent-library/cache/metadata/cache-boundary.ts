import type { LanguageModelV3Message } from '@ai-sdk/provider';
import type { ModelMessage, SystemModelMessage } from '@ai-sdk/provider-utils';
import { getAgentplaceMetadata } from '../../kernel/utils/message-parts.ts';

/** Durable system-prefix markers. Values are part of the stored conversation format. */
export const CacheBoundary = {
  Common: 'common',
  Project: 'project',
} as const;

export type CacheBoundary = (typeof CacheBoundary)[keyof typeof CacheBoundary];

/** Unknown markers and non-system messages do not define a cache boundary. */
export function getCacheBoundary(
  message: LanguageModelV3Message | ModelMessage,
): CacheBoundary | undefined {
  if (message.role !== 'system') return undefined;
  const boundary = getAgentplaceMetadata(message)?.cacheBoundary;
  if (boundary === CacheBoundary.Common || boundary === CacheBoundary.Project) return boundary;
  return undefined;
}

export function setCacheBoundary(message: SystemModelMessage, boundary: CacheBoundary): void {
  message.providerOptions = {
    ...message.providerOptions,
    agentplace: { ...message.providerOptions?.agentplace, cacheBoundary: boundary },
  };
}
