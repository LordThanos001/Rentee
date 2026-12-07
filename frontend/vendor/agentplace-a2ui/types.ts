/**
 * A2UI v0.9 wire payload types (a2ui.org/specification/v0.9-a2ui), as carried
 * inside AG-UI CUSTOM events. Per-type prop validation belongs to the catalog
 * schema, so component props stay loose here.
 */

/** One node of the flat adjacency-list tree. */
export interface A2uiComponentNode {
  id: string;
  component: string;
  children?: string[];
  child?: string;
  [prop: string]: unknown;
}

export interface CreateSurfacePayload {
  surfaceId: string;
  catalogId: string;
  /** Provisional content owned by an existing Render tool call, never an accepted answer. */
  previewToolCallId?: string;
  /** Accepted Render being previewed over. Reuse its call identity to reject stale previews. */
  replacesToolCallId?: string;
  theme?: Record<string, unknown>;
  sendDataModel?: boolean;
  /** Carried opaque; not validated. */
  version?: string;
  /** Non-web channel projection — every surface instance carries an
   *  agent-authored markdown fallback for channels without an A2UI emitter. */
  fallbackMarkdown?: string;
}

export interface UpdateComponentsPayload {
  surfaceId: string;
  components: A2uiComponentNode[];
  /** Existing Render call identity for observing accepted client application. */
  toolCallId?: string;
  previewToolCallId?: string;
  version?: string;
}

export interface DeleteSurfacePayload {
  surfaceId: string;
  /** Delete only if this call still owns the provisional surface. */
  previewToolCallId?: string;
  version?: string;
}

/** Client-side surface record (store shape; components keyed by node id). */
export interface A2uiSurface {
  surfaceId: string;
  catalogId: string;
  previewToolCallId?: string;
  theme?: Record<string, unknown>;
  components: ReadonlyMap<string, A2uiComponentNode>;
}
