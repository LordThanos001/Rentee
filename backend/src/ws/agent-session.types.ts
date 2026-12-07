import type { WebSocket } from 'ws';
import type { RpcPeer } from '../../vendor/agentplace-transport/RpcPeer';

import type { AgentContent, Attachment } from '../bl/agent/agent-library';
import type { MemoryEntry } from '../types';
import type { AgentRunPresentationCapability } from '../bl/messaging/agent-run-presentation.ts';
import type { ActiveSurfaceContext } from '../types.ts';
import type {
  SessionStatus as SessionStatusGeneric,
  StoredContent as StoredContentGeneric,
  SessionInfo as SessionInfoGeneric,
} from '../../../shared';

export type SessionStatus = SessionStatusGeneric;
export type StoredContent = StoredContentGeneric<AgentContent>;
export type SessionInfo = SessionInfoGeneric;

export interface AgentSessionOptions {
  sessionKey: string;
  userId: string;
  configId: string;
  ttlMs: number;
  messageLocaleSelector?: (formatLocale: string) => string;
  now?: () => number;
}

/**
 * A connected client tracked by the session.
 * connectionId is unique per WebSocket connection (not per session).
 */
export interface SessionClient {
  connectionId: string;
  rpcPeer: RpcPeer;
  ws: WebSocket; // kept for cleanup (close on session end)
}

export interface PendingMessage {
  id: string;
  params: MessageSendParams;
  rpcPeer: RpcPeer;
  connectionId: string;
  responseId: string;
}

export interface MessageSendParams {
  content: string;
  files?: Attachment[];
  instruction?: string;
  memoryBank?: MemoryEntry[];
  metadata?: Record<string, unknown>;
  hidden?: boolean;
  presentation?: string;
  activeSurface: ActiveSurfaceContext | null;
  runPresentation: AgentRunPresentationCapability;
}

/** The browser-owned inputs a turn runs with: the presentation contract and the visitor's notes. */
export interface SessionTurnInputs {
  presentation?: string;
  memoryBank?: MemoryEntry[];
}

export interface MessageAbortParams {
  responseId: string;
}
