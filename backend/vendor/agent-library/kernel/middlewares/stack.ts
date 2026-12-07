import type { LanguageModelV3 } from '@ai-sdk/provider';
import { wrapLanguageModel, type LanguageModelMiddleware } from 'ai';
import { ToolCallIdNormalizationMiddleware } from '../../defaults/middlewares/tool-call-id-normalization.middleware.ts';
import { DocumentFilenameMiddleware } from '../../defaults/middlewares/document-filename.middleware.ts';
import type { KernelModelMiddleware, KernelModelMiddlewareContext } from './types.ts';

/**
 * Wraps a model with consumer middlewares and mandatory document filename projection.
 * Tool-call id normalization is appended last HERE — never at
 * consumer call sites — so it is innermost (closest to the provider) by
 * construction: `wrapLanguageModel` applies the LAST array element innermost.
 * Anything placed after it would observe internal `_ap_` ids on what it
 * believes is the outgoing prompt.
 */
export function wrapModelWithKernelMiddlewares(params: {
  model: LanguageModelV3;
  ctx: KernelModelMiddlewareContext;
  middlewares: KernelModelMiddleware[];
}): LanguageModelV3 {
  const collected: LanguageModelMiddleware[] = [];
  for (const mw of params.middlewares) {
    const created = mw.create(params.ctx);
    if (!created) {
      continue;
    }
    if (Array.isArray(created)) {
      collected.push(...created);
    } else {
      collected.push(created);
    }
  }

  collected.push(new DocumentFilenameMiddleware(params.model.provider).create());
  collected.push(new ToolCallIdNormalizationMiddleware(params.model.provider).create(params.ctx));
  return wrapLanguageModel({ model: params.model, middleware: collected });
}
