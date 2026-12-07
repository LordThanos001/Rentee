import type { IStateNode } from '../../vendor/agent-library/state/state-node-types.ts';
import { SerialQueue } from '../../vendor/agent-library/core/serial-queue.ts';

export type UiStateWriteNode = Pick<IStateNode<Record<string, unknown>>, 'data' | 'load' | 'set'>;

const writes = new WeakMap<UiStateWriteNode, SerialQueue>();

/**
 * Serialize browser writes and render seeds on their shared runtime node. Read inside
 * the queue so a seed cannot overwrite a visitor write that was still being persisted.
 * Persistence and RPC deadlines remain owned by StateTree; this is not a cross-VM lock.
 */
export function writeUiState(
  node: UiStateWriteNode,
  update: (current: Record<string, unknown> | null) => Record<string, unknown>,
): Promise<void> {
  let queue = writes.get(node);
  if (!queue) {
    queue = new SerialQueue();
    writes.set(node, queue);
  }
  return queue.enqueueAndWait(async () => {
    await node.load();
    await node.set(update(node.data));
  });
}
