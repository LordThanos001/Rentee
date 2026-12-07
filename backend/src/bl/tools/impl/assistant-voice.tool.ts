/**
 * PlayVoiceAssistance Tool
 *
 * Speaks an answer aloud through the agent's UI on a typed turn. A session that can
 * switch to voice registers it on every turn, so its tool list stays the same; while the
 * visitor is talking by voice the reply itself is spoken, and a call returns that it is
 * not available.
 */
import { z } from 'zod';
import {
  ToolModel,
  type ToolExecuteContext,
  type ToolExecuteResult,
} from '../../agent/agent-library.ts';

const PlayVoiceAssistanceSchema = z.object({
  text: z.string().describe('A brief spoken takeaway of the answer, not the screen content'),
});

type PlayVoiceAssistanceInput = z.infer<typeof PlayVoiceAssistanceSchema>;

/** The facts of the current turn that decide whether a separate spoken answer is needed. */
export interface PlayVoiceAssistanceTurn {
  voiceActive: boolean;
}

export class PlayVoiceAssistanceTool extends ToolModel<PlayVoiceAssistanceInput> {
  readonly #turn: PlayVoiceAssistanceTurn;

  constructor(turn: PlayVoiceAssistanceTurn = { voiceActive: false }) {
    super({
      name: 'playVoiceAssistance',
      description:
        'Applies only on typed turns: speak a brief takeaway when the visitor asked to hear the ' +
        'answer or speech clearly helps; the screen remains the answer, so do not read it aloud. ' +
        'When the visitor is talking by voice, the reply is already spoken.',
      parametersSchema: PlayVoiceAssistanceSchema,
      toolType: 'function',
      isStrict: false,
    });
    this.#turn = turn;
  }

  async execute(
    input: PlayVoiceAssistanceInput,
    _ctx: ToolExecuteContext,
  ): Promise<ToolExecuteResult> {
    if (this.#turn.voiceActive) {
      return {
        output:
          'Not available in this turn: the visitor is talking by voice, so your reply is already spoken.',
      };
    }
    return {
      output: input.text ?? '',
      uiProps: {
        text: input.text,
      },
    };
  }
}
