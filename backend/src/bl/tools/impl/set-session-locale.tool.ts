import { z } from 'zod';
import { ToolModel, type ToolExecuteResult } from '../../agent/agent-library.ts';
import type { SessionLocaleRuntime } from '../../messaging/session-locale-runtime.ts';

export const SetSessionLocaleSchema = z
  .object({
    locale: z
      .string()
      .min(1)
      .max(128)
      .refine(isCanonicalLocale, 'locale must be one canonical BCP-47 language tag'),
    evidence: z
      .enum(['explicit', 'conversation'])
      .describe(
        'explicit: the visitor directly requests a language. conversation: their own utterance clearly changes language.',
      ),
  })
  .strict();

type SetSessionLocaleInput = z.infer<typeof SetSessionLocaleSchema>;

export class SetSessionLocaleTool extends ToolModel<SetSessionLocaleInput> {
  readonly #runtime: SessionLocaleRuntime;

  constructor(runtime: SessionLocaleRuntime) {
    super({
      name: 'SetSessionLocale',
      description:
        'Set the shared language for replies, voice and authored screen content. Before replying, ' +
        "call for a direct language request or when the visitor's own utterance clearly changes " +
        'language, including an unambiguous one-word greeting. A previous manual choice does not ' +
        'prevent a later conversational switch. Quoted material, names, places, code, links, ' +
        'ambiguous tokens such as “OK” and mixed-language fragments alone are not switch evidence. ' +
        'Use the returned language immediately, without preparation narration. Interface controls ' +
        'update separately; their status does not block your answer.',
      parametersSchema: SetSessionLocaleSchema,
      toolType: 'function',
      isStrict: true,
      isStreaming: false,
      skipOffload: true,
    });
    this.#runtime = runtime;
  }

  async execute(input: SetSessionLocaleInput): Promise<ToolExecuteResult> {
    const committed = await this.#runtime.propose(input.locale, input.evidence);
    const stableUi = this.#runtime.stableUi(committed);
    return {
      output: JSON.stringify({
        committed: {
          messageLocale: committed.messageLocale,
          formatLocale: committed.formatLocale,
          source: committed.source,
          revision: committed.revision,
        },
        stableUi,
      }),
    };
  }
}

function isCanonicalLocale(value: string): boolean {
  try {
    const locales = Intl.getCanonicalLocales(value.trim());
    return locales.length === 1 && locales[0] === value;
  } catch {
    return false;
  }
}
