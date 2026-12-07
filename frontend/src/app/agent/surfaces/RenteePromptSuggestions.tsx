import type { FC } from 'react';
import { ArrowUpRight, Sparkles } from 'lucide-react';
import { useSurfaceAction } from '@/app/lib/a2ui/surface-context.ts';

export const RenteePromptSuggestions: FC<{ prompts: readonly [string, string] }> = ({ prompts }) => {
  const dispatch = useSurfaceAction();

  return (
    <aside className="w-full min-w-0 space-y-3 rounded-2xl border border-border bg-muted/30 p-4 sm:p-5" aria-label="Suggested questions for Rentee">
      <div className="flex items-center gap-2">
        <Sparkles size={16} className="text-primary" aria-hidden="true" />
        <h3 className="text-sm font-semibold">Not sure what to ask next?</h3>
      </div>
      <div className="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
        {prompts.map((prompt) => (
          <div key={prompt} className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-border bg-card p-3 sm:flex-row sm:items-center">
            <p className="min-w-0 flex-1 text-sm leading-relaxed">{prompt}</p>
            <button
              type="button"
              disabled={!dispatch}
              onClick={() => dispatch?.('rentee_suggested_prompt', { prompt }, prompt)}
              className="inline-flex min-h-10 shrink-0 cursor-pointer items-center justify-center gap-2 self-start rounded-full bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 sm:self-auto"
              aria-label={`Ask Rentee: ${prompt}`}
            >
              Ask Rentee
              <ArrowUpRight size={14} aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
    </aside>
  );
};
