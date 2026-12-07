export type ModelProtocol =
  | 'bedrock-converse'
  | 'anthropic-messages'
  | 'openai-responses'
  | 'other';

/** Classify the SDK adapter's wire protocol, independently of the model vendor or billing route. */
export function modelProtocol(provider: string | undefined): ModelProtocol {
  switch (provider) {
    case 'amazon-bedrock':
      return 'bedrock-converse';
    case 'anthropic.messages':
    case 'vertex.anthropic.messages':
    case 'bedrock.anthropic.messages':
      return 'anthropic-messages';
    case 'openai.responses':
    case 'bedrock-mantle.responses':
      return 'openai-responses';
    default:
      return 'other';
  }
}
