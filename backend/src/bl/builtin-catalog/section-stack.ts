/**
 * SectionStack — composite screen contract: ONE `RenderSurface` call composes one or
 * more existing components onto one surface. Built via a factory
 * at registry-assembly time so the section enum, validation, fallback, and
 * node expansion stay derived from whatever contracts the agent ships
 * (agent screens + platform builtins). Compiles to a REAL A2UI adjacency
 * list (Column root + one child per section) — no runtime component of its
 * own. A section whose contract authors its own `compose` / `composePartial`
 * expands through them, so authored composition and progressive reveal work
 * inside the stack exactly as they would on their own.
 * Pattern credit: PROD agent m0yiv1jsbo7a (agent-zone original).
 */
import {
  resolvePendingAction,
  validateComponentProps,
  type ComponentContract,
  type FallbackLocalization,
  type PropSpec,
} from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import type { A2uiComponentNode } from '../../../vendor/agentplace-a2ui/types.ts';
import { settledArrayPrefix } from '../../../vendor/agentplace-a2ui/partial-input.ts';
import { isRecord } from '../../util/type-guards.ts';
import { compactComponentSpec } from './catalog-text.ts';
import { composeGenericPartial } from './generic-partial.ts';
import { normalizeContractProps } from './prop-normalization.ts';

export const SECTION_STACK_NAME = 'SectionStack';

const STACK_ROOT_COMPONENT = 'Column';
const COMPOSED_ROOT_ID = 'root';

interface StackSection {
  component: string;
  props: Record<string, unknown>;
}

/** Section props are repaired against their own contract, so every reader (validation,
 *  composition, preview, fallback) sees the same normalized values. */
function readSections(
  subContracts: Record<string, ComponentContract>,
  props: Record<string, unknown>,
): StackSection[] {
  const raw = Array.isArray(props.sections) ? props.sections : [];
  const sections: StackSection[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) {
      continue;
    }
    const component = typeof entry.component === 'string' ? entry.component : '';
    const sectionProps = isRecord(entry.props) ? entry.props : {};
    const sub = component === SECTION_STACK_NAME ? undefined : subContracts[component];
    sections.push({
      component,
      props: sub ? normalizeContractProps(sub, sectionProps) : sectionProps,
    });
  }
  return sections;
}

function validateSections(
  subContracts: Record<string, ComponentContract>,
  props: Record<string, unknown>,
): string[] {
  const sections = readSections(subContracts, props);
  if (sections.length === 0) {
    return ['sections must be a non-empty array of {component, props} objects.'];
  }
  const problems: string[] = [];
  const publishOwners = new Map<string, string>();
  const failedComponents = new Set<ComponentContract>();
  sections.forEach((section, index) => {
    const label = `Section ${index + 1}`;
    if (section.component === SECTION_STACK_NAME) {
      problems.push(`${label}: a SectionStack cannot nest another SectionStack.`);
      return;
    }
    const sub = subContracts[section.component];
    if (!sub) {
      const valid = Object.keys(subContracts)
        .filter((name) => name !== SECTION_STACK_NAME)
        .join(', ');
      problems.push(`${label}: unknown component "${section.component}". Valid: ${valid}.`);
      return;
    }
    const sectionProblems = [
      ...validateComponentProps(sub, section.props),
      ...(sub.validateProps?.(section.props) ?? []),
    ];
    for (const problem of sectionProblems) {
      problems.push(`${label} (${section.component}): ${problem}`);
    }
    if (sectionProblems.length > 0) {
      failedComponents.add(sub);
    }
    for (const key of Object.keys(sub.publishes ?? {})) {
      const owner = publishOwners.get(key);
      if (owner) {
        problems.push(
          `${label} (${section.component}) writes ${key}, already written by ${owner} — ` +
            'at most one such interactive section per page.',
        );
      } else {
        publishOwners.set(key, section.component);
      }
    }
  });
  for (const sub of failedComponents) {
    problems.push(`Expected props:\n${compactComponentSpec(sub)}`);
  }
  return problems;
}

/**
 * A section's identity, as opposed to its position. Two renders of the same
 * screen must reuse the same node id so React reconciles by key and whatever
 * the visitor typed survives; two DIFFERENT screens must not, or the DOM is
 * reused and typed values cross between unrelated forms.
 *
 * Identity comes from the contract's own key fields where it has them — a
 * form's field ids are `required` and are already the data-model binding key
 * (`/form/{id}`), so DOM identity and data identity agree. Components with no
 * such key fall back to an ordinal scoped to their component name, so
 * inserting a section of one kind does not renumber sections of another.
 */
function identityKey(section: {
  component: string;
  props?: Record<string, unknown>;
}): string | null {
  const fields = section.props?.['fields'];
  if (!Array.isArray(fields)) {
    return null;
  }
  const ids = fields
    .map((field) => (isRecord(field) ? field['id'] : undefined))
    .filter((id): id is string => typeof id === 'string');
  return ids.length > 0 ? ids.join(',') : null;
}

/** Short stable digest — ids travel on the wire and show up in logs. */
function shortHash(input: string): string {
  let hash = 5381;
  for (let index = 0; index < input.length; index++) {
    hash = ((hash << 5) + hash + input.charCodeAt(index)) | 0;
  }
  return (hash >>> 0).toString(36);
}

export function sectionNodeId(
  section: { component: string; props?: Record<string, unknown> },
  index: number,
  componentsInOrder: readonly string[],
): string {
  const key = identityKey(section);
  if (key) {
    return `${section.component}-${shortHash(key)}`;
  }
  let ordinal = 0;
  for (let i = 0; i < index && i < componentsInOrder.length; i++) {
    if (componentsInOrder[i] === section.component) {
      ordinal++;
    }
  }
  return `${section.component}-${ordinal}`;
}

/**
 * A section's nodes under its stable id. A section whose contract has no `compose` is one leaf
 * node. Otherwise its composed tree is placed under the section:
 *
 * - when the composed root is the section's own component, that root takes the section id, so
 *   the component renders once, whether it is a single node or a parent of more nodes;
 * - otherwise a section node of the section's component is added with the composed tree as its
 *   only child, so readers of the stack's direct children still see which component it is.
 *
 * Every other composed node is re-identified under the section id (`${sectionId}/${nodeId}`),
 * with `children` and `child` references rewritten, which keeps ids unique across sections and
 * stable from preview to final render.
 *
 * `identityProps` are the section props the section node carries beneath any props of its own:
 * the complete props in a final render, nothing in a preview. Stack readers (screen context,
 * voice projection, InspectSurface, control resolution) rebuild a section from the stack's direct
 * children, so a final authored section carries its props on the section node as well as across
 * the composed nodes. That duplication is deliberate; a preview carries only what its composer
 * chose to show, so no half-written value reaches the wire.
 */
function expandSection(
  section: StackSection,
  sectionId: string,
  composed: readonly A2uiComponentNode[],
  identityProps: Record<string, unknown>,
): A2uiComponentNode[] {
  const root = composed.find((node) => node.id === COMPOSED_ROOT_ID) ?? composed[0];
  if (!root) {
    return [{ ...identityProps, id: sectionId, component: section.component }];
  }
  const rootIsSection = root.component === section.component;
  const rename = (nodeId: string) =>
    rootIsSection && nodeId === root.id ? sectionId : `${sectionId}/${nodeId}`;
  const nodes = composed.map((node) => renameNode(node, rename));
  if (rootIsSection) {
    return nodes.map((node) =>
      node.id === sectionId ? { ...identityProps, ...node, component: section.component } : node,
    );
  }
  return [
    { ...identityProps, id: sectionId, component: section.component, children: [rename(root.id)] },
    ...nodes,
  ];
}

function renameNode(
  node: A2uiComponentNode,
  rename: (nodeId: string) => string,
): A2uiComponentNode {
  const renamed: A2uiComponentNode = { ...node, id: rename(node.id) };
  if (Array.isArray(node.children)) {
    renamed.children = node.children.map(rename);
  }
  if (typeof node.child === 'string') {
    renamed.child = rename(node.child);
  }
  return renamed;
}

function leafNode(section: StackSection, sectionId: string): A2uiComponentNode {
  return { ...section.props, id: sectionId, component: section.component };
}

/**
 * A complete section's nodes through its contract's own `compose` when it has one. The stack
 * also composes complete sections of a call that is still streaming, before validation, so an
 * authored `compose` that throws on such props degrades to the leaf node instead of ending
 * the preview.
 */
function completeSectionNodes(
  sub: ComponentContract | undefined,
  section: StackSection,
  sectionId: string,
): A2uiComponentNode[] {
  if (!sub?.compose) {
    return [leafNode(section, sectionId)];
  }
  try {
    return expandSection(section, sectionId, sub.compose(section.props), section.props);
  } catch {
    return [leafNode(section, sectionId)];
  }
}

function composeSections(
  subContracts: Record<string, ComponentContract>,
  props: Record<string, unknown>,
): A2uiComponentNode[] {
  const sections = readSections(subContracts, props);
  const order = sections.map((section) => section.component);
  const ids = sections.map((section, index) => sectionNodeId(section, index, order));
  return [
    { id: 'root', component: STACK_ROOT_COMPONENT, children: ids },
    ...sections.flatMap((section, index) =>
      completeSectionNodes(subContracts[section.component], section, ids[index] as string),
    ),
  ];
}

/**
 * Progressive composition for streamed input: a leading run of `sections`
 * counts as complete once a LATER element has started in the parsed array
 * (the `elementStream` completeness test). The last-seen element is never
 * counted complete on its own — a partial parse gives no signal that it has
 * stopped growing.
 *
 * The section being written may additionally reveal its safe partial props
 * before displacement: through its contract's own partial composer when it has
 * one, expanded exactly as its final `compose` will be, otherwise (or while that
 * composer has nothing ready) through the schema-driven `composeGenericPartial`.
 * It takes the node id its final render will have, so the finished section
 * replaces it in place.
 */
function composePartialSections(
  subContracts: Record<string, ComponentContract>,
  props: Record<string, unknown>,
): { nodes: A2uiComponentNode[] } {
  const sections = readSections(subContracts, props);
  const settled = settledArrayPrefix(sections, (section) => section.component.length > 0);
  const nodes = composeSections(subContracts, { sections: settled });
  const writing = sections[settled.length];
  const sub = writing ? subContracts[writing.component] : undefined;
  if (!writing || !sub) {
    return { nodes };
  }
  const id = sectionNodeId(
    writing,
    settled.length,
    sections.map((section) => section.component),
  );
  const preview = writingSectionNodes(sub, writing, id);
  if (preview.length > 0) {
    nodes[0].children?.push(id);
    nodes.push(...preview);
  }
  return { nodes };
}

function writingSectionNodes(
  sub: ComponentContract,
  writing: StackSection,
  sectionId: string,
): A2uiComponentNode[] {
  const partial = sub.composePartial?.(writing.props).nodes ?? [];
  if (partial.length > 0) {
    return expandSection(writing, sectionId, partial, {});
  }
  const generic = composeGenericPartial(sub, writing.props);
  return generic ? [{ ...generic, id: sectionId }] : [];
}

function genericSectionFallback(component: string, props: Record<string, unknown>): string {
  const bits: string[] = [];
  const heading = props.highlight ?? props.question;
  for (const [key, value] of Object.entries(props)) {
    if (['highlight', 'question'].includes(key)) continue;
    if (key === 'title' && heading !== undefined) continue;
    if ((key === 'body' || key === 'subtitle') && 'message' in props) continue;
    if (key === 'description' && 'explanation' in props) continue;
    if (typeof value === 'string' && value.length > 0) {
      bits.push(['message', 'explanation'].includes(key) ? value : `${key}: ${value}`);
    }
    if (bits.length >= 4) {
      break;
    }
  }
  const label = typeof heading === 'string' ? heading : component;
  return [label && `**${label}**`, ...bits].filter(Boolean).join('\n');
}

function sectionsFallback(
  subContracts: Record<string, ComponentContract>,
  props: Record<string, unknown>,
  localization?: FallbackLocalization,
): string {
  const parts = readSections(subContracts, props).map((section) => {
    const sub = subContracts[section.component];
    if (sub?.fallbackTemplate) {
      try {
        return sub.fallbackTemplate(section.props, localization);
      } catch {
        return genericSectionFallback(section.component, section.props);
      }
    }
    return genericSectionFallback(section.component, section.props);
  });
  return parts.filter((part) => part.length > 0).join('\n\n---\n\n');
}

export function createSectionStackContract(
  subContracts: Record<string, ComponentContract>,
): ComponentContract {
  const stackable = Object.keys(subContracts).filter((name) => name !== SECTION_STACK_NAME);
  const sectionItems: Record<string, PropSpec> = {
    component: {
      type: 'string',
      required: true,
      enum: stackable,
      description: 'Which component this section renders.',
    },
    props: {
      type: 'object',
      required: true,
      description:
        "This component's own props ONLY, exactly as the catalog defines them " +
        '(same names, same shapes). Never include surfaceId or dataModel here. ' +
        'At most ONE interactive section of a given kind (one Form, ' +
        "one OptionGrid, one ChoiceBoard) per page — they share the page's data model.",
    },
  };
  return {
    component: SECTION_STACK_NAME,
    purpose:
      'Composes complete, independently useful components into ONE surface, top-to-bottom in ' +
      'one call. Use when blocks belong together but do not need one tightly coupled contract; use ' +
      'one custom component when they do. ' +
      'Lead with the recognizable answer or primary group; following sections support it. ' +
      'Local section titles do not each become page heroes. Include readable explanation when data alone does not answer. ' +
      'With a live viewer, completed leading sections and supported growing prose can appear ' +
      'while later content is still being written; order sections accordingly.',
    props: {
      sections: {
        type: 'array',
        required: true,
        description:
          'The blocks needed for this answer, rendered top-to-bottom in this order. ' +
          'Never nest a SectionStack inside a SectionStack.',
        items: sectionItems,
      },
    },
    publishes: {},
    actions: {},
    validateProps: (props) => validateSections(subContracts, props),
    compose: (props) => composeSections(subContracts, props),
    composePartial: (props) => composePartialSections(subContracts, props),
    fallbackTemplate: (props, localization) => sectionsFallback(subContracts, props, localization),
    pendingAction: (props) => {
      for (const section of readSections(subContracts, props)) {
        const sub = subContracts[section.component];
        const result = sub ? resolvePendingAction(sub, section.props) : null;
        if (result) {
          return result;
        }
      }
      return null;
    },
  };
}
