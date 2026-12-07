import { compactionSummaryRequest } from '../../kernel/middlewares/compaction-summary-request.ts';
import type { LanguageModelV3CallOptions } from '@ai-sdk/provider';
import type { LanguageModelMiddleware } from 'ai';
import type {
  KernelModelMiddleware,
  KernelModelMiddlewareContext,
} from '../../kernel/middlewares/types.ts';

/**
 * Captures the logical prompt after consumer middlewares, before the kernel's
 * mandatory provider projections. Keeps internal tool IDs for diagnostics;
 * provider filename/ID normalization and SDK serialization can still change it.
 */
export class FinalPromptCaptureMiddleware implements KernelModelMiddleware {
  create(ctx: KernelModelMiddlewareContext): LanguageModelMiddleware {
    return {
      specificationVersion: 'v3',
      transformParams: async ({ params }) => {
        const opts = params as LanguageModelV3CallOptions;
        if (!compactionSummaryRequest(opts)) {
          ctx.state.setLastFinalPrompt?.(opts.prompt);
        }
        return opts;
      },
    };
  }
}
