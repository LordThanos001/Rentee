import type { Attachment } from './files';
import type { PresentationTarget } from '../../../../../shared/ws-protocol.ts';

export interface UserMessagePayloadBaseI {
  id: string;
}

export interface UserTextMessagePayloadI extends UserMessagePayloadBaseI {
  type: 'TXT';
  content: string;
}

export interface UserAudioMessagePayloadI extends UserMessagePayloadBaseI {
  type: 'audio';
  content: {
    data: string;
    text?: string;
  };
}

export type UserMessagePayloadT = UserTextMessagePayloadI | UserAudioMessagePayloadI;

export type SendMessagePropsBase = {
  files?: Attachment[];
  metadata?: Record<string, unknown>;
  conversationHistory?: any[];
  presentationTarget?: PresentationTarget;
  /** Resolves admission independently from the response stream. */
  onAdmitted?: (receipt: { responseId: string; queued: boolean }) => void;
};

export type SendMessagePropsT = SendMessagePropsBase &
  ({ instruction: string; audio?: never } | { audio: string; instruction?: never });
