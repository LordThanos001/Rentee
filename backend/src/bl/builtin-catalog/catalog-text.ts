import {
  isSinglePropSpec,
  type ComponentContract,
  type PropSpec,
} from '../../../vendor/agentplace-a2ui/contract-schema.ts';

export type RenderCatalogMode = 'full' | 'index';

function typeLabel(spec: PropSpec): string {
  if (spec.enum && spec.enum.length > 0) {
    return spec.enum.join('|');
  }
  if (spec.type === 'array' && spec.items) {
    if (isSinglePropSpec(spec.items)) {
      return `array of ${spec.items.type}`;
    }
    return `array of {${Object.keys(spec.items).join(', ')}}`;
  }
  return spec.type;
}

function propLine(name: string, type: string, spec: PropSpec, indent: string): string {
  const required = spec.required ? ' (required)' : '';
  const description = spec.description ? ` — ${spec.description}` : '';
  return `${indent}- ${name}: ${type}${required}${description}`;
}

/**
 * One bullet per prop. Object items (array of objects, or an object's fields) are listed one
 * level deep as indented sub-bullets so their enums and required markers stay visible; deeper
 * shapes collapse to their field names.
 */
export function compactPropSpec(name: string, spec: PropSpec): string {
  if (!spec.items || isSinglePropSpec(spec.items) || spec.enum?.length) {
    return propLine(name, typeLabel(spec), spec, '');
  }
  const type = spec.type === 'array' ? 'array of objects' : spec.type;
  const itemLines = Object.entries(spec.items).map(([itemName, itemSpec]) =>
    propLine(itemName, typeLabel(itemSpec), itemSpec, '  '),
  );
  return [propLine(name, type, spec, ''), ...itemLines].join('\n');
}

export function compactComponentSpec(contract: ComponentContract): string {
  const props = Object.entries(contract.props).map(([name, spec]) => compactPropSpec(name, spec));
  return [`### ${contract.component}`, contract.purpose, ...props].join('\n');
}

function firstSentence(text: string): string {
  const end = text.search(/[.!?](\s|$)/);
  return end === -1 ? text : text.slice(0, end + 1);
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function componentIndexLine(contract: ComponentContract): string {
  return `- ${contract.component}: ${singleLine(firstSentence(contract.purpose))}`;
}

function byComponentName(a: ComponentContract, b: ComponentContract): number {
  if (a.component < b.component) {
    return -1;
  }
  if (a.component > b.component) {
    return 1;
  }
  return 0;
}

export function catalogText(
  contracts: Record<string, ComponentContract>,
  mode: RenderCatalogMode,
): string {
  const ordered = Object.values(contracts).sort(byComponentName);
  if (mode === 'index') {
    return ordered.map(componentIndexLine).join('\n');
  }
  return ordered.map(compactComponentSpec).join('\n\n');
}

export function renderCatalogMode(value: string | undefined): RenderCatalogMode {
  return value === 'index' ? 'index' : 'full';
}
