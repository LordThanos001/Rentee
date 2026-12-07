import {
  ContentType,
  type AgentContent,
  type AgentRunOutcome,
  type IToolRegistry,
  ToolRegistry,
  type ToolModel,
  type ToolExecuteContext,
  type ToolExecuteResult,
  type TurnContinuation,
  type TurnPolicy,
} from '../agent/agent-library.ts';
import type { ProviderType } from '../agent/model-provider.service.ts';
import { log } from '../../util/logger.ts';
import { isRecord } from '../../util/type-guards.ts';
import {
  reduceSurfaceEvent,
  type ReducedSurface,
} from '../../../vendor/agentplace-a2ui/surface-reduction.ts';

export class PresentationDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PresentationDeliveryError';
  }
}

/** Restrict correction to this agent's published visitor-facing Surface tools. */
export function presentationRecoveryTools(toolRegistry: IToolRegistry): ToolModel[] {
  return toolRegistry.getAllTools().filter((tool) => tool.getComponentName() === 'Surface');
}

type ToolExecute = NonNullable<ToolModel['execute']>;

const RENDER_ONLY_RESULT = 'Only the screen render is available now.';
const ALREADY_RENDERED_RESULT = 'Skipped because the correction already rendered the answer.';

/**
 * The turn's own tool catalog for the presentation correction, in the same order and with every
 * definition (name, description, schema, strictness) untouched, so the correction request keeps
 * the cached prompt prefix. Only execution changes:
 * - a render tool executes once per correction, and never with input state;
 * - any other tool returns a short instruction to render instead, without running and without a
 *   visitor-facing component.
 */
export function catalogPreservingRecoveryTools(
  toolRegistry: IToolRegistry,
  renderNames: readonly string[],
): ToolModel[] {
  const claim = singleClaim();
  return toolRegistry.getAllTools().map((tool) => {
    if (!renderNames.includes(tool.getName())) {
      return correctionView(tool, async () => ({ output: RENDER_ONLY_RESULT }), {
        visible: false,
      });
    }
    return correctionView(tool, singleUseRender(tool, claim), { visible: true });
  });
}

function singleClaim(): () => boolean {
  let claimed = false;
  return () => {
    if (claimed) {
      return false;
    }
    claimed = true;
    return true;
  };
}

/** Claim one execution before any partial rendering or parallel tool calls can publish. */
function singleUseRender(tool: ToolModel, claim: () => boolean): ToolExecute {
  return async (
    input: Record<string, unknown>,
    ctx: ToolExecuteContext,
  ): Promise<ToolExecuteResult> => {
    if (!claim()) {
      return { output: ALREADY_RENDERED_RESULT };
    }
    ctx.abortSignal?.throwIfAborted();
    if (Object.hasOwn(input, 'dataModel')) {
      throw new Error('Presentation correction cannot change input state.');
    }
    const execute = tool.execute;
    if (!execute) {
      throw new Error('The render tool cannot execute');
    }
    return execute.call(tool, input, ctx);
  };
}

/**
 * The same tool object seen through a view that replaces only `execute`, turns off partial
 * input and, for a tool that is not `visible`, shows no component to the visitor. Definitions and
 * every other behavior stay the tool's own. Methods run against the tool itself, which keeps its
 * private state reachable.
 */
function correctionView(
  tool: ToolModel,
  execute: ToolExecute,
  options: { visible: boolean },
): ToolModel {
  const hiddenComponentName = (): string | null => null;
  return new Proxy(tool, {
    get(target, property) {
      if (property === 'execute') {
        return target.execute ? execute : undefined;
      }
      if (property === 'wantsPartialInput') {
        return false;
      }
      if (property === 'getComponentName' && !options.visible) {
        return hiddenComponentName;
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * How the correction step restricts the model to the render tools on each route without
 * changing the tool catalog:
 * - OpenAI Responses (direct and Mantle): an allowed-tools selection, which leaves the cached
 *   catalog intact;
 * - Claude: the turn's own tool choice, because forcing a tool is incompatible with extended
 *   thinking and changing the choice invalidates cached messages; the feedback and the guard steer
 *   the render;
 * - every other route: a required tool call.
 */
function recoverySelection(
  provider: ProviderType,
  renderNames: readonly string[],
): Pick<TurnContinuation, 'toolChoice' | 'providerOptions'> {
  switch (provider) {
    case 'openai':
    case 'amazon-bedrock-mantle':
      return {
        providerOptions: {
          openai: { allowedTools: { toolNames: [...renderNames], mode: 'required' } },
        },
      };
    case 'anthropic':
    case 'amazon-bedrock':
      return {};
    default:
      return { toolChoice: 'required' };
  }
}

const DELIVERY_FEEDBACK = [
  'Internal presentation feedback: the completed answer has not been delivered to the screen.',
  'Faithfully present that answer using the RenderSurface tool, with finishTurn: true.',
  'Keep the agent instructions, grounded facts and committed session language.',
  'Choose the composition appropriate to the current request; continue the active artifact when appropriate or create a genuinely different artifact.',
  'Do not default to a standing answer field, invent facts, repeat actions, research, or add a prose closing.',
  'Preserve existing bindings; do not seed or reset input state.',
].join(' ');

/** Delivery policy for the original accepted turn; never creates or merges another run. */
export function createPresentationDeliveryPolicy(params: {
  toolRegistry: IToolRegistry;
  respectCompletionIntent: boolean;
  responseId: string;
  failureMessage: string;
  activeTargetPresent: boolean;
  timeoutMs?: number;
  /** The route of the turn's model; selects how the correction is restricted to renderers. */
  provider: ProviderType;
}): { observe: (items: readonly AgentContent[]) => void; turn: TurnPolicy } {
  let surface: SurfaceEvidence | null = null;
  let recoveryStartedAt: number | null = null;
  const renderNames = presentationRecoveryTools(params.toolRegistry).map((tool) => tool.getName());
  const failure = new PresentationDeliveryError(params.failureMessage);

  const observe = (items: readonly AgentContent[]): void => {
    for (const content of items) {
      if (params.respectCompletionIntent && surface?.isFinal) {
        return;
      }
      if (!isSettledSurface(content) || (recoveryStartedAt !== null && surface)) {
        continue;
      }
      surface = surfaceEvidence(content);
    }
  };

  const turn: TurnPolicy = async ({ outcome }) => {
    if (recoveryStartedAt !== null) {
      const succeeded = recoverableOutcome(outcome) && surface !== null;
      log(succeeded ? 'info' : 'warn', {
        event: succeeded ? 'presentation.recovery.succeeded' : 'presentation.recovery.failed',
        responseId: params.responseId,
        durationMs: Date.now() - recoveryStartedAt,
        reason: succeeded ? 'rendered' : 'no-valid-final-render',
        toolName: surface?.toolName,
        surfaceId: surface?.surfaceId,
      });
      return { shouldStop: true, ...(succeeded ? {} : { error: failure }) };
    }
    if (!recoverableOutcome(outcome) || surface) {
      return { shouldStop: true };
    }
    if (!hasCompletedAnswer(outcome) || renderNames.length === 0) {
      log('warn', {
        event: 'presentation.delivery.failed',
        responseId: params.responseId,
        reason: renderNames.length === 0 ? 'no-renderer' : 'no-completed-answer',
      });
      return { shouldStop: true, error: failure };
    }
    recoveryStartedAt = Date.now();
    surface = null;
    log('info', {
      event: 'presentation.recovery.started',
      responseId: params.responseId,
      activeTargetPresent: params.activeTargetPresent,
      availableRenderToolCount: renderNames.length,
    });
    return {
      shouldStop: false,
      continuation: {
        feedback: DELIVERY_FEEDBACK,
        toolRegistry: new ToolRegistry(
          catalogPreservingRecoveryTools(params.toolRegistry, renderNames),
        ),
        stopAtToolNames: renderNames,
        ...recoverySelection(params.provider, renderNames),
        timeoutMs: params.timeoutMs ?? 15_000,
        failure,
      },
    };
  };
  return { observe, turn };
}

function recoverableOutcome(outcome: AgentRunOutcome): boolean {
  return (
    outcome.status === 'ok' &&
    outcome.stopReason !== 'max-steps' &&
    outcome.finishReason !== 'content-filter' &&
    outcome.finishReason !== 'length' &&
    outcome.finishReason !== 'error'
  );
}

function hasCompletedAnswer(outcome: AgentRunOutcome): boolean {
  if (outcome.status !== 'ok' || outcome.finalStepEmpty) {
    return false;
  }
  const message = outcome.history.findLast((entry) => entry.role === 'assistant');
  if (!message) {
    return false;
  }
  if (typeof message.content === 'string') {
    return message.content.trim().length > 0;
  }
  return (
    !message.content.some((part) => part.type === 'tool-call') &&
    message.content.some((part) => part.type === 'text' && part.text.trim().length > 0)
  );
}

function isSettledSurface(
  content: AgentContent,
): content is Extract<AgentContent, { type: typeof ContentType.Component }> {
  return (
    content.type === ContentType.Component &&
    content.componentName === 'Surface' &&
    (!content.streaming ||
      content.streaming.state === 'output-available' ||
      content.streaming.state === 'output-error')
  );
}

interface SurfaceEvidence {
  toolName: string;
  surfaceId: string;
  isFinal: boolean;
}

function surfaceEvidence(content: AgentContent): SurfaceEvidence | null {
  if (!isSettledSurface(content) || content.streaming?.state !== 'output-available') {
    return null;
  }
  const surfaceId = content.props.surfaceId;
  const toolName = content.streaming.toolName;
  if (typeof surfaceId !== 'string' || !surfaceId || typeof toolName !== 'string' || !toolName) {
    return null;
  }
  const replay = content.props.surfaceReplay;
  if (!Array.isArray(replay)) {
    return null;
  }
  const surfaces = new Map<string, ReducedSurface>();
  for (const event of replay) {
    if (!isRecord(event) || typeof event.name !== 'string') {
      return null;
    }
    reduceSurfaceEvent(surfaces, event.name, event.value);
  }
  if (!surfaces.get(surfaceId)?.components.has('root')) {
    return null;
  }
  return { toolName, surfaceId, isFinal: content.streaming.input?.finishTurn === true };
}
