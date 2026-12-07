/**
 * Generic surface tool: contract-agnostic platform code. The agent renders every screen through
 * one `RenderSurface` tool that drives the section-stack contract — ordered sections of any
 * catalog component. The schema, validation, event emission, dataModel seeding and the catalog
 * text in the description all derive from the contracts. This file never names a component.
 */
import { isDeepStrictEqual } from 'node:util';
import { jsonSchema } from '@ai-sdk/provider-utils';
import {
  ToolModel,
  type StateTree,
  type ToolExecuteContext,
  type ToolExecuteResult,
  type ToolParameters,
  type AgentState,
} from '../../agent/agent-library.ts';
import { getSessionKey, type DevServerAppState } from '../../agent/agent-state.ts';
import { isRecord } from '../../../util/type-guards.ts';
import { log } from '../../../util/logger.ts';
import {
  contractToFlatToolSchema,
  resolvePendingAction,
  type ComponentContract,
  type FallbackLocalization,
} from '../../../../vendor/agentplace-a2ui/contract-schema.ts';
import type { A2uiComponentNode } from '../../../../vendor/agentplace-a2ui/types.ts';
import { settledStringProp } from '../../../../vendor/agentplace-a2ui/partial-input.ts';
import { writeUiState } from '../../ui-state-write.ts';
import { A2UI_EVENT_NAMES } from '../../../../vendor/agentplace-a2ui/event-names.ts';
import {
  buildSurfaceEvents,
  mergeSeedIntoUiState,
  decodeRecordStrings,
  splitToolInput,
} from './render-surface.helpers.ts';
import type { SurfaceSnapshot } from '../../../types.ts';
import { SECTION_STACK_NAME } from '../../builtin-catalog/section-stack.ts';
import { sectionCatalog } from '../../builtin-catalog/assemble-surface-contracts.ts';
import { normalizeContractProps } from '../../builtin-catalog/prop-normalization.ts';
import { catalogText, type RenderCatalogMode } from '../../builtin-catalog/catalog-text.ts';

export const RENDER_SURFACE_TOOL_NAME = 'RenderSurface';

const EMPTY_SURFACE_SNAPSHOT: SurfaceSnapshot = {
  isPopulated: false,
  renderContract: null,
  sections: [],
  visibleSections: [],
};

interface SurfaceStreamProgress {
  surfaceId: string;
  toolCallId: string;
  snapshot: SurfaceSnapshot;
  createdSurface: boolean;
  lastEmittedNodes: A2uiComponentNode[] | null;
  /** At least one emission carried readable content, not just the empty frame. */
  emittedContent: boolean;
}

/**
 * Did an emission put anything on the screen, or only the frame? The opening
 * tick composes a bare root with no children — a skeleton the visitor reads as
 * "still loading," not as content that streamed.
 */
function carriesPreviewContent(nodes: readonly A2uiComponentNode[]): boolean {
  if (nodes.length > 1) {
    return true;
  }
  const root = nodes[0];
  if (!root) {
    return false;
  }
  return Object.keys(root).some((key) => key !== 'id' && key !== 'component' && key !== 'children');
}

function buildToolDescription(contract: ComponentContract): string {
  return (
    `Render the ${contract.component} screen the visitor sees. ${contract.purpose} ` +
    `The screen carries its own content — don't repeat its contents back in prose. ` +
    `Write authored display content, including initial titles and contextual labels, in the ` +
    `committed session language. Shell and platform controls/errors remain catalog-owned. ` +
    `Fill props ONLY from real data (business facts, tool results, the visitor's own inputs). ` +
    `Re-use the same surfaceId to update its composition. Omitted components disappear; their ` +
    `saved values remain at their existing bindings. dataModel initializes missing values, not ` +
    `resets or edits. Keep field and option identities stable to reuse visitor input.`
  );
}

export interface SurfaceToolParams {
  contract: ComponentContract;
  catalogId: string;
  stateTree?: StateTree | null;
  sessionKey?: string;
  /** Structural state before this render first touches its target. Absent
   *  when the caller has no live screen source. */
  getSurfaceSnapshot?: (surfaceId: string) => SurfaceSnapshot;
  localization?: FallbackLocalization;
  /**
   * Tool name. The default `Render<Component>` applies only to a tool built directly over one
   * contract, as tests and lab tooling do; the agent's registry builds `RenderSurface` through
   * `createRenderSurfaceTool`, which always sets the name.
   */
  name?: string;
  /** Model-facing description; like `name`, the contract-derived default is per-contract only. */
  description?: string;
}

/**
 * One tool over one contract; the agent's render tool is built by `createRenderSurfaceTool`.
 *
 * `isStreaming: true` so the progressive-render path sees partial input while
 * the screen is still being written. Those partial emissions carry no display
 * value — the stage renders from the A2UI surface store, and the client drops
 * non-terminal `Surface` content.
 *
 * `eagerInputStreaming: true` so providers that would otherwise buffer a tool's
 * input send it as the model writes it.
 *
 * `execute()`'s `uiProps.surfaceReplay` carries the same AG-UI custom events
 * (`built.events`) already emitted live onto the run's event stream. It rides
 * `uiProps` into `ContentCapture` and CONTENT# alongside every other tool
 * result, so a session recreated after a restart can replay the screen
 * verbatim from CONTENT# without re-running contracts. The client never
 * reads this field — surfaces render from the live event stream.
 */
export class SurfaceTool extends ToolModel<Record<string, unknown>> {
  readonly #contract: ComponentContract;
  readonly #catalogId: string;
  readonly #stateTree: StateTree | null;
  readonly #sessionKey: string | undefined;
  readonly #getSurfaceSnapshot: ((surfaceId: string) => SurfaceSnapshot) | undefined;
  readonly #localization: FallbackLocalization | undefined;
  /** Per-toolCallId progressive-render state — see `streamPartialInput`. */
  readonly #progress = new Map<string, SurfaceStreamProgress>();
  readonly #completedCalls = new Set<string>();

  constructor(params: SurfaceToolParams) {
    super({
      name: params.name ?? `Render${params.contract.component}`,
      description: params.description ?? buildToolDescription(params.contract),
      parametersSchema: jsonSchema(contractToFlatToolSchema(params.contract)) as ToolParameters,
      toolType: 'function',
      isStrict: false,
      audience: 'visitor',
      isStreaming: true,
      eagerInputStreaming: true,
    });
    this.#contract = params.contract;
    this.#catalogId = params.catalogId;
    this.#stateTree = params.stateTree ?? null;
    this.#sessionKey = params.sessionKey;
    this.#getSurfaceSnapshot = params.getSurfaceSnapshot;
    this.#localization = params.localization;
    // A contract with no progressive composition can never emit from the hook —
    // tell the kernel so it skips parsing this tool's input deltas altogether.
    this.wantsPartialInput = params.contract.composePartial != null;
  }

  /** Surface tools emit a content anchor so the surface id, channel projection,
   *  and replay metadata persist through the normal stream/recovery path. The
   *  browser selects the active page from A2UI surface identity; it does not
   *  position the screen relative to this part. */
  getComponentName(): string {
    return 'Surface';
  }

  /**
   * Progressive render, called during input streaming with the
   * best-effort-parsed accumulated tool input. No-ops unless the contract
   * defines `composePartial` — a plain
   * single-component contract has no structural notion of "one element
   * complete, the rest still writing," so guessing at one here risks
   * showing a broken partial component (missing required props). Doing
   * nothing for that case is the safe choice; `execute()` still renders it
   * atomically as it does today.
   *
   * `createSurface` is emitted exactly once per toolCallId; every later call in
   * this method emits `updateComponents` only.
   *
   * A populated target keeps its accepted composition until readable preview
   * content arrives. Replacement previews name that accepted Render call so a
   * stale preview cannot overwrite a newer answer. Legacy targets without that
   * identity stay atomic. The surface reducers retain the accepted composition
   * for rollback; final execution remains the only acceptance path.
   */
  streamPartialInput(
    partial: unknown,
    emit: (name: string, value: unknown) => void,
    ctx: { toolCallId: string },
  ): void {
    const composePartial = this.#contract.composePartial;
    if (!composePartial || !isRecord(partial) || this.#completedCalls.has(ctx.toolCallId)) {
      return;
    }
    const surfaceId = settledStringProp(partial, 'surfaceId');
    if (!surfaceId) {
      return;
    }

    const progress = this.#progressFor(ctx.toolCallId, surfaceId);
    if (
      progress.surfaceId !== surfaceId ||
      (progress.snapshot.isPopulated && !progress.snapshot.toolCallId)
    ) {
      return;
    }

    const props = decodeRecordStrings(normalizeContractProps(this.#contract, partial));
    const { nodes } = composePartial(props);
    if (progress.snapshot.isPopulated && !carriesPreviewContent(nodes)) {
      return;
    }

    if (!progress.createdSurface) {
      emit(A2UI_EVENT_NAMES.createSurface, {
        surfaceId,
        catalogId: this.#catalogId,
        fallbackMarkdown: '',
        previewToolCallId: ctx.toolCallId,
        ...(progress.snapshot.toolCallId
          ? { replacesToolCallId: progress.snapshot.toolCallId }
          : {}),
      });
      progress.createdSurface = true;
    } else if (isDeepStrictEqual(nodes, progress.lastEmittedNodes)) {
      return;
    }
    progress.lastEmittedNodes = nodes;
    if (carriesPreviewContent(nodes)) {
      progress.emittedContent = true;
    }
    emit(A2UI_EVENT_NAMES.updateComponents, {
      surfaceId,
      components: nodes,
      previewToolCallId: ctx.toolCallId,
    });
  }

  #progressFor(toolCallId: string, surfaceId: string): SurfaceStreamProgress {
    const existing = this.#progress.get(toolCallId);
    if (existing) {
      return existing;
    }
    const created: SurfaceStreamProgress = {
      surfaceId,
      toolCallId,
      snapshot: this.#snapshotFor(surfaceId),
      createdSurface: false,
      lastEmittedNodes: null,
      emittedContent: false,
    };
    this.#progress.set(toolCallId, created);
    return created;
  }

  #snapshotFor(surfaceId: string): SurfaceSnapshot {
    return this.#getSurfaceSnapshot?.(surfaceId) ?? EMPTY_SURFACE_SNAPSHOT;
  }

  /**
   * Why `execute()`'s render did or did not stream progressively — attached to the
   * `surface.rendered` log so a builder can tell "platform declined to stream" apart
   * from "my contract is wrong."
   *
   * Reads `progress.snapshot` (the snapshot captured before streaming began) rather
   * than a fresh `#snapshotFor(surfaceId)` call: by the time `execute()` runs, the
   * live snapshot may already reflect this same call's own streamed emissions, which
   * would misreport a fresh stream as "already populated."
   *
   * `progress.surfaceId === surfaceId` is required before crediting 'streamed': a
   * provisional stream for one surfaceId (later abandoned, e.g. the model changes its
   * mind mid-call) must not be reported as this render's own outcome once `execute()`
   * lands on a different, final surfaceId — that surface never itself streamed.
   *
   * Creating the surface is not itself streaming: the opening tick emits an empty
   * frame, which the visitor reads as a loading skeleton. 'streamed' is credited only
   * once a readable node was emitted ahead of `execute()`; a run that never got
   * past the frame reports 'skipped:frame-only'.
   */
  #progressiveOutcome(
    progress: SurfaceStreamProgress | undefined,
    surfaceId: string,
    snapshot: SurfaceSnapshot,
  ):
    | 'not-progressive'
    | 'streamed'
    | 'skipped:populated-surface'
    | 'skipped:frame-only'
    | 'skipped:no-ticks' {
    if (!this.#contract.composePartial) {
      return 'not-progressive';
    }
    const ownStream = progress?.surfaceId === surfaceId ? progress : undefined;
    if (ownStream?.emittedContent) {
      return 'streamed';
    }
    if (snapshot.isPopulated && !snapshot.toolCallId) {
      return 'skipped:populated-surface';
    }
    return ownStream?.createdSurface ? 'skipped:frame-only' : 'skipped:no-ticks';
  }

  #discardProgressiveSurface(
    progress: SurfaceStreamProgress | undefined,
    emitCustomEvent: ToolExecuteContext['emitCustomEvent'],
  ): void {
    if (!progress?.createdSurface || !emitCustomEvent) {
      return;
    }
    emitCustomEvent(A2UI_EVENT_NAMES.deleteSurface, {
      surfaceId: progress.surfaceId,
      previewToolCallId: progress.toolCallId,
    });
  }

  async execute(
    input: Record<string, unknown>,
    ctx: ToolExecuteContext,
  ): Promise<ToolExecuteResult> {
    const { surfaceId, props, dataModel } = splitToolInput(this.#contract, input);
    const progress = this.#progress.get(ctx.toolCallId);
    this.#completedCalls.add(ctx.toolCallId);
    const snapshot =
      progress?.surfaceId === surfaceId ? progress.snapshot : this.#snapshotFor(surfaceId);
    const progressive = this.#progressiveOutcome(progress, surfaceId, snapshot);
    this.#progress.delete(ctx.toolCallId);

    if (input.finishTurn !== undefined && typeof input.finishTurn !== 'boolean') {
      this.#discardProgressiveSurface(progress, ctx.emitCustomEvent);
      throw new Error('finishTurn must be a boolean when provided.');
    }

    let built: ReturnType<typeof buildSurfaceEvents>;
    try {
      ctx.abortSignal?.throwIfAborted();
      built = buildSurfaceEvents({
        surfaceId,
        toolCallId: ctx.toolCallId,
        contract: this.#contract,
        catalogId: this.#catalogId,
        props,
        localization: this.#localization,
      });
    } catch (error) {
      this.#discardProgressiveSurface(progress, ctx.emitCustomEvent);
      throw error;
    }

    if (built.ok === false) {
      this.#discardProgressiveSurface(progress, ctx.emitCustomEvent);
      throw new Error(built.error);
    }

    if (!ctx.emitCustomEvent) {
      throw new Error(
        `${this.name} is unavailable in this run: the runtime does not support emitting AG-UI custom events.`,
      );
    }

    if (progress && progress.surfaceId !== surfaceId) {
      this.#discardProgressiveSurface(progress, ctx.emitCustomEvent);
    }

    try {
      ctx.abortSignal?.throwIfAborted();
      if (dataModel && Object.keys(dataModel).length > 0) {
        await this.#seedSurfaceDataModel(ctx, surfaceId, dataModel);
      }
      ctx.abortSignal?.throwIfAborted();
    } catch (error) {
      if (progress?.surfaceId === surfaceId) {
        this.#discardProgressiveSurface(progress, ctx.emitCustomEvent);
      }
      throw error;
    }

    for (const event of built.events) {
      ctx.emitCustomEvent(event.name, event.value);
    }

    // Server emission timing; this is not an acknowledgement of browser paint.
    log('info', {
      event: 'surface.rendered',
      component: this.#contract.component,
      surfaceId,
      toolCallId: ctx.toolCallId,
      progressive,
    });

    // The projection travels on the content anchor (fallbackMarkdown below),
    // never in this model-visible output.
    const hasLiveViewer = (ctx.sessionType ?? 'web') === 'web';
    let output: string;
    if (hasLiveViewer) {
      output = `${this.#contract.component} update emitted for surface ${surfaceId}. This does not confirm browser display or the visitor's current selection.`;
    } else {
      output = `${this.#contract.component} rendered on surface ${surfaceId}. No live viewer on this channel — the screen's markdown fallback is the delivered form.`;
    }
    const pendingAction = resolvePendingAction(this.#contract, props);
    return {
      output,
      uiProps: {
        surfaceId,
        component: this.#contract.component,
        sourceProps: props,
        surfaceReplay: built.events,
        ...(pendingAction ? { pendingAction } : {}),
      },
      fallbackMarkdown: built.fallbackMarkdown,
    };
  }

  async #seedSurfaceDataModel(
    ctx: ToolExecuteContext,
    surfaceId: string,
    dataModel: Record<string, unknown>,
  ): Promise<void> {
    if (!this.#stateTree) {
      return;
    }
    const agentState = ctx.runner.state as AgentState<unknown, DevServerAppState>;
    const sessionKey = getSessionKey(agentState) ?? this.#sessionKey;
    if (!sessionKey) {
      return;
    }
    const node = this.#stateTree.sessions.get(sessionKey).uiState;
    await writeUiState(node, (current) => mergeSeedIntoUiState(current, surfaceId, dataModel));
  }
}

const RENDER_SURFACE_GUIDANCE = [
  "Render the screen the visitor sees as ordered sections. Each section is one component from the catalog below with that component's own props.",
  'One section or many: lead with the answer, supporting sections follow. Re-use the same surfaceId to replace that screen.',
  'Write surfaceId first, then sections in reading order, so the screen can appear while you write.',
  "Fill props only from real data (business facts, tool results, the visitor's inputs). Write display text in the committed session language.",
];

const CATALOG_HEADINGS: Record<RenderCatalogMode, string> = {
  full: 'Catalog:',
  index:
    'Catalog (name and purpose). Before using a component whose props you have not seen in this conversation, call InspectSurface with operation "components" and its names.',
};

/**
 * The agent's single render tool. Agent contracts shadow builtins of the same name, including
 * the section stack itself; every other contract becomes a section the tool can render, listed
 * in the description in the given catalog mode.
 */
export function createRenderSurfaceTool(params: {
  agentContracts: Record<string, ComponentContract>;
  builtinContracts: Record<string, ComponentContract>;
  catalogId: string;
  mode: RenderCatalogMode;
  stateTree?: StateTree | null;
  sessionKey?: string;
  getSurfaceSnapshot?: (surfaceId: string) => SurfaceSnapshot;
  localization?: FallbackLocalization;
}): SurfaceTool {
  const stack =
    params.agentContracts[SECTION_STACK_NAME] ?? params.builtinContracts[SECTION_STACK_NAME];
  if (!stack) {
    throw new Error(`${RENDER_SURFACE_TOOL_NAME} needs the ${SECTION_STACK_NAME} contract.`);
  }
  const catalog = sectionCatalog(params);
  const description = [
    ...RENDER_SURFACE_GUIDANCE,
    CATALOG_HEADINGS[params.mode],
    catalogText(catalog, params.mode),
  ].join('\n\n');
  return new SurfaceTool({
    contract: stack,
    catalogId: params.catalogId,
    name: RENDER_SURFACE_TOOL_NAME,
    description,
    stateTree: params.stateTree,
    sessionKey: params.sessionKey,
    getSurfaceSnapshot: params.getSurfaceSnapshot,
    localization: params.localization,
  });
}
