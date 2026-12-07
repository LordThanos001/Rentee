/**
 * Progressive preview for a contract that writes no `composePartial` of its own, driven by
 * its `PropSpec`s alone. A streamed prop appears only once it can be shown as written:
 * prose grows character by character, while identities, enums, URLs, media sources,
 * bindings and non-string values wait until a later key has started. Arrays show their
 * settled items, plus the item being written once its required fields can be shown.
 */
import {
  isSinglePropSpec,
  validatePropValue,
  type ComponentContract,
  type PropSpec,
  type PropStream,
} from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { isSettledKey, settledArrayPrefix } from '../../../vendor/agentplace-a2ui/partial-input.ts';
import type { A2uiComponentNode } from '../../../vendor/agentplace-a2ui/types.ts';
import { isRecord } from '../../util/type-guards.ts';

const IDENTITY_PROP_NAME = /^(id|key|src|href|url|uri|path|poster|binding|ref)$/i;
const IDENTITY_PROP_SUFFIX = /[a-z](Id|Ids|Key|Url|Uri|Src|Href|Path|Ref)$/;
const IDENTITY_DESCRIPTION = /\bURL\b|https?:\/\/|agent-storage:|\bbinding\b/i;

/** The prop's streaming policy: its own `stream`, else the default for its name and type.
 *  For an array, `grow` means items appear one by one; `settled` waits for the whole array. */
export function propStreamPolicy(name: string, spec: PropSpec): PropStream {
  if (spec.stream) {
    return spec.stream;
  }
  if (spec.type === 'array') {
    return 'grow';
  }
  if (spec.type !== 'string' || (spec.enum?.length ?? 0) > 0) {
    return 'settled';
  }
  if (
    IDENTITY_PROP_NAME.test(name) ||
    IDENTITY_PROP_SUFFIX.test(name) ||
    IDENTITY_DESCRIPTION.test(spec.description)
  ) {
    return 'settled';
  }
  return 'grow';
}

function hasStarted(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

function isScalar(spec: PropSpec): boolean {
  return spec.type === 'string' || spec.type === 'number' || spec.type === 'boolean';
}

/**
 * The part of one prop value that is safe to show, or `undefined` when none is. `settled`
 * says whether the value has stopped growing (a later sibling has started, or its parent
 * has settled).
 */
function streamedValue(
  component: string,
  name: string,
  spec: PropSpec,
  value: unknown,
  settled: boolean,
): unknown {
  const policy = propStreamPolicy(name, spec);
  if (!hasStarted(value)) {
    return undefined;
  }
  if (spec.type === 'array') {
    if (policy === 'settled' && !settled) {
      return undefined;
    }
    return streamedArray(component, name, spec, value, settled);
  }
  if (settled) {
    return value;
  }
  if (policy === 'grow' && typeof value === 'string') {
    return value;
  }
  return undefined;
}

function streamedArray(
  component: string,
  name: string,
  spec: PropSpec,
  value: unknown,
  settled: boolean,
): unknown[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const settledItems = settled ? value : settledArrayPrefix(value, hasStarted);
  const shown = settledItems.map((item) => settledItem(component, spec, item));
  if (!settled && settledItems.length === value.length - 1) {
    const growing = growingItem(component, name, spec, value[value.length - 1]);
    if (growing !== undefined) {
      shown.push(growing);
    }
  }
  const valid = validItemPrefix(component, name, spec, shown);
  return valid.length > 0 ? valid : undefined;
}

/** Cut at the first item whose own fields fail validation, keeping the order stable. */
function validItemPrefix(
  component: string,
  name: string,
  spec: PropSpec,
  items: unknown[],
): unknown[] {
  const valid: unknown[] = [];
  for (const item of items) {
    if (item === undefined || validatePropValue(name, spec, [item], component).length > 0) {
      break;
    }
    valid.push(item);
  }
  return valid;
}

function settledItem(component: string, spec: PropSpec, item: unknown): unknown {
  const items = spec.items;
  if (!items || isSinglePropSpec(items) || !isRecord(item)) {
    return item;
  }
  return composeFields(component, items, item, true) ?? undefined;
}

function growingItem(component: string, name: string, spec: PropSpec, item: unknown): unknown {
  const items = spec.items;
  if (!items) {
    return undefined;
  }
  if (isSinglePropSpec(items)) {
    return items.type === 'string' ? streamedValue(component, name, items, item, false) : undefined;
  }
  if (!isRecord(item)) {
    return undefined;
  }
  return composeFields(component, items, item, false) ?? undefined;
}

/**
 * The showable fields of one object, or `null` when a required field is absent or not yet
 * showable — the whole object then waits.
 */
function composeFields(
  component: string,
  specs: Record<string, PropSpec>,
  record: Record<string, unknown>,
  parentSettled: boolean,
): Record<string, unknown> | null {
  const fields: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(specs)) {
    const settled = parentSettled || isSettledKey(record, name);
    const shown = streamedValue(component, name, spec, record[name], settled);
    if (shown !== undefined) {
      fields[name] = shown;
    } else if (spec.required) {
      return null;
    }
  }
  return fields;
}

/**
 * Preview node for a contract without its own `composePartial`, or `null` while its
 * identity is incomplete (the caller shows no node for it). Every required scalar must be
 * showable — a download without its path or an image without its source is not a preview —
 * while required arrays may still be partial, so at least one of them suffices. A contract
 * with no required props needs any one prop. Because shown values only ever grow, a node
 * once emitted is never withdrawn by a later partial.
 */
export function composeGenericPartial(
  contract: ComponentContract,
  partialProps: Record<string, unknown>,
): A2uiComponentNode | null {
  const props: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(contract.props)) {
    if (!Object.hasOwn(partialProps, name)) {
      continue;
    }
    const settled = isSettledKey(partialProps, name);
    const shown = streamedValue(contract.component, name, spec, partialProps[name], settled);
    if (
      shown !== undefined &&
      validatePropValue(name, spec, shown, contract.component).length === 0
    ) {
      props[name] = shown;
    }
  }
  if (!isRenderable(contract, props)) {
    return null;
  }
  return { ...props, id: 'root', component: contract.component };
}

function isRenderable(contract: ComponentContract, props: Record<string, unknown>): boolean {
  const required = Object.entries(contract.props).filter(([, spec]) => spec.required);
  if (required.length === 0) {
    return Object.keys(props).length > 0;
  }
  const scalars = required.filter(([, spec]) => isScalar(spec));
  if (!scalars.every(([name]) => Object.hasOwn(props, name))) {
    return false;
  }
  return scalars.length > 0 || required.some(([name]) => Object.hasOwn(props, name));
}
