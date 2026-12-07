import { z } from 'zod';
import { ToolModel, type ToolExecuteResult } from '../../agent/agent-library.ts';
import {
  MAX_VISITOR_FACT_LENGTH,
  isVisitorFact,
  readVisitorContextUpdate,
} from '../../../../../shared/visitor-context.ts';
import type { MemoryEntry } from '../../../../../shared/ws-protocol.ts';

const schema = z
  .object({
    operation: z
      .enum(['upsert', 'remove', 'clear'])
      .optional()
      .describe(
        'upsert adds or amends a fact; remove forgets the supplied id; clear forgets all visitor context.',
      ),
    id: z
      .string()
      .optional()
      .describe('Existing note ID for amendment or removal. Omit only to add.'),
    summary: z
      .string()
      .max(MAX_VISITOR_FACT_LENGTH)
      .optional()
      .describe(
        'One concise visitor fact or unfinished decision, preserving its scope. Required for upsert. A trip constraint is not a lifelong preference.',
      ),
  })
  .refine(
    (value) => readVisitorContextUpdate(value) !== null,
    'Supply a valid visitor context operation.',
  );

export const VISITOR_CONTEXT_TOOL = 'persistToMemoryBank';

export class PersistToMemoryBankTool extends ToolModel<z.infer<typeof schema>> {
  readonly #knownIds: ReadonlySet<string>;

  constructor(memories: readonly MemoryEntry[]) {
    super({
      name: VISITOR_CONTEXT_TOOL,
      description:
        'Maintain useful visitor context for later conversations in this browser. Add a new fact, ' +
        'amend its existing ID on correction, or remove it on request. At the 15-note limit, ' +
        'consolidate a relevant existing note instead of dropping unrelated facts. ' +
        'Perform necessary updates before a closing Render. This requests a browser write; it does not confirm durable storage.',
      parametersSchema: schema,
      toolType: 'function',
      isStreaming: true,
      isStrict: false,
    });
    this.#knownIds = new Set(memories.filter(isVisitorFact).map((fact) => fact.id));
  }

  async execute(input: z.infer<typeof schema>): Promise<ToolExecuteResult> {
    const update = readVisitorContextUpdate(input);
    if (!update) {
      return { output: 'Invalid visitor context update. Nothing was requested.' };
    }
    if (update.operation !== 'clear' && update.id && !this.#knownIds.has(update.id)) {
      throw new Error(
        'Unknown visitor note ID. No browser write was requested. ' +
          'For amendment or removal, copy the exact ID from the current visitor_context and retry. ' +
          'Do not add a duplicate note to work around an incorrect ID.',
      );
    }
    return {
      output: 'Visitor context update requested in this browser; persistence is not confirmed.',
      uiProps: update,
    };
  }
}
