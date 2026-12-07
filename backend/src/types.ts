export type AgentMessageTypeT = 'TXT' | 'Component' | 'Tool';
export interface IncomingMessageBasicI {
  messageId: string;
  contentId?: string;
  responseId?: string;
  previousVersion?: string;
}

export interface AgentMessagePayloadBasicI extends IncomingMessageBasicI {
  type: AgentMessageTypeT;
  content: any;
  index?: number | null;
}

export interface AgentTextMessagePayloadI extends AgentMessagePayloadBasicI {
  type: 'TXT';
  content: string;
}

export interface AgentToolPayloadI extends AgentMessagePayloadBasicI {
  type: 'Tool';
  tool: any;
  content: any;
}

export interface AgentComponentMessagePayloadI extends AgentMessagePayloadBasicI {
  type: 'Component';
  content: {
    componentName: string;
    componentCode: string;
    componentId: string;
    props: Record<string, any>;
  };
  tool?: any;
}

export type AgentMessagePayloadT =
  | AgentTextMessagePayloadI
  | AgentComponentMessagePayloadI
  | AgentToolPayloadI;

export type AgentMessageT = {
  componentName: string;
  type: AgentMessagePayloadT['type'];
  content: AgentMessagePayloadT['content'];
  id: string;
  role: MessageRoles.agent;
};

export enum MessageRoles {
  user = 'user',
  agent = 'assistant',
}

export interface UserTextMessagePayloadI {
  type: 'TXT';
  content: string;
}

export interface UserAudioMessagePayloadI {
  type: 'audio';
  content: {
    data: string;
    text?: string;
  };
}

export type UserMessagePayloadT = UserTextMessagePayloadI | UserAudioMessagePayloadI;

export type UserMessageT = {
  type: UserMessagePayloadT['type'];
  content: UserMessagePayloadT['content'];
  id: string;
  role: MessageRoles.user;
  files?: Attachment[];
};

import type { MemoryEntry } from '../../shared';
import type { Attachment, SessionType } from './bl/agent/agent-library';
import type { AgentRunPresentationCapability } from './bl/messaging/agent-run-presentation.ts';
export type { MemoryEntry } from '../../shared';

export interface SurfaceSection {
  readonly component: string;
  readonly props: Readonly<Record<string, unknown>>;
}

export interface SurfaceSnapshot {
  readonly isPopulated: boolean;
  readonly toolCallId?: string;
  readonly renderContract: string | null;
  readonly sections: ReadonlyArray<SurfaceSection>;
  readonly visibleSections: ReadonlyArray<SurfaceSection>;
}

/** Server-owned description of the surface selected when a browser turn was dispatched. */
export interface ActiveSurfaceContext {
  readonly surfaceId: string;
  readonly contentId?: string;
  readonly renderContract: string | null;
  readonly sections: ReadonlyArray<SurfaceSection>;
  readonly nodes?: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

export type SendMessageParamsT = {
  configId: string;
  message:
    | { type: 'TXT'; content: string }
    | { type: 'audio'; content: { data: string; text?: string } };
  instruction: string;
  metadata?: Record<string, unknown>;
  files?: Attachment[];
  renderedMessages?: PreviewMessageT[];
  memories?: MemoryEntry[];
  /** Client-authored rendering-contract note, injected into the prompt. */
  presentation?: string;
  /** Trusted runtime capability; never sourced from caller-authored metadata. */
  runPresentation?: AgentRunPresentationCapability;
  /** Trusted surface context resolved by the session when the request is accepted. */
  activeSurface?: ActiveSurfaceContext | null;
  /**
   * Structural state captured before a render first touches its target screen.
   * Supplied only by a caller that has a live surface source (the WS session);
   * absent for HTTP, MCP, trigger and cron.
   */
  getSurfaceSnapshot?: (surfaceId: string) => SurfaceSnapshot;
  /** Trusted WebSocket attachment that originated this turn, when one exists. */
  localizationAttachmentId?: string;
  /**
   * Content id the host already gave this message when it broadcast it, so the durable user
   * record and the live item are one entry. Generated when the host shows no live copy.
   */
  userMessageId?: string;
  /** Session key for context storage - allows tools to access session info */
  sessionKey?: string;
  /** Session type for agent-library categorization. Defaults to 'web' in agent.runHandle(). */
  sessionType?: SessionType;
  /** Human-readable session name. */
  sessionName?: string;
};

export type UIMessageT = AgentMessageT | UserMessageT;

export type PreviewMessageT = UIMessageT;
