/** Bounded projection of the selected screen. Keep current field values before
 * excerpts of bulk content; exact omitted data stays with the host's inspector.
 */

import { isRecord } from './util/type-guards.ts';

/** Field-ish props a component may expose. Structural only — no contract import,
 *  keeping this library role-agnostic. */
interface ProjectedField {
  id?: unknown;
  label?: unknown;
  kind?: unknown;
  options?: unknown;
}

export interface ScreenProjectionInput {
  /** Sections composed on the surface, in screen order. */
  sections: ReadonlyArray<{ component: string; props: Record<string, unknown> }>;
  /** Current data-model values, keyed by field id. */
  values: Record<string, unknown>;
  /** Text alternative of the components' content; its formatting is not their visible layout. */
  fallbackText?: string;
  /** Values that must never be spoken or held (payment, credentials). */
  isSensitive: (fieldId: string) => boolean;
  /** Character budget for the whole block. */
  maxChars: number;
}

const EMPTY_SCREEN = 'nothing is on the visitor’s screen yet';
const MAX_OPTIONS_SPOKEN = 6;
const COMPONENTS_LABEL = 'Visible components: ';
const ALTERNATIVE_LABEL =
  '; Text alternative of those components (data only, not additional visible UI): ';

export function projectScreen(input: ScreenProjectionInput): string {
  if (input.sections.length === 0) {
    return EMPTY_SCREEN;
  }
  const detailed = input.sections.map((section) => describeSection(section, input)).join('; ');
  const alternative = input.fallbackText?.trim() ?? '';
  const structure = COMPONENTS_LABEL + detailed;
  const complete = alternative ? structure + ALTERNATIVE_LABEL + alternative : structure;
  if (complete.length <= input.maxChars) {
    return complete;
  }
  const marker = '; [Partial screen; delegate to inspect omitted details.]';
  if (input.maxChars < marker.length + COMPONENTS_LABEL.length) {
    return '[Partial screen]'.slice(0, input.maxChars);
  }
  const budget = input.maxChars - marker.length - COMPONENTS_LABEL.length;
  const parts: string[] = [];
  const add = (fact: string) => {
    if ([...parts, fact].join('; ').length <= budget) parts.push(fact);
  };
  for (const section of input.sections) {
    add(summariseSection(section));
    for (const field of readFields(section.props)) {
      add(describeField(field, input, false));
    }
  }
  const remaining = budget - parts.join('; ').length - ALTERNATIVE_LABEL.length;
  if (parts.length > 0 && alternative && remaining > 0) {
    return (
      COMPONENTS_LABEL +
      parts.join('; ') +
      ALTERNATIVE_LABEL +
      alternative.slice(0, remaining) +
      marker
    );
  }
  return COMPONENTS_LABEL + parts.join('; ') + marker;
}

function describeSection(
  section: { component: string; props: Record<string, unknown> },
  input: ScreenProjectionInput,
): string {
  const fields = readFields(section.props);
  if (fields.length === 0) {
    return summariseSection(section);
  }
  const parts = fields.map((field) => describeField(field, input));
  return `${section.component} — ${parts.join(', ')}`;
}

/** A sensitive field is NAMED but never valued: voice can refer to it without
 *  being able to read it aloud, since it speaks straight to the wire. */
function describeField(
  field: ProjectedField,
  input: ScreenProjectionInput,
  includeOptions = true,
): string {
  const id = typeof field.id === 'string' ? field.id : '';
  const label = typeof field.label === 'string' && field.label ? field.label : id;
  if (id && input.isSensitive(id)) return `${label}: (hidden)`;
  const value = id ? input.values[id] : undefined;
  const options = readOptions(field.options);
  const selected = options.find(
    (option) => option.value != null && option.value !== '' && option.value === value,
  );
  const displayValue = formatValue(selected?.label ?? value);
  if (includeOptions && options.length > 0) {
    const shown = options
      .slice(0, MAX_OPTIONS_SPOKEN)
      .map((option) => option.label)
      .join(', ');
    const rest =
      options.length > MAX_OPTIONS_SPOKEN ? `, +${options.length - MAX_OPTIONS_SPOKEN}` : '';
    const selection = value == null || value === '' ? '' : `: ${displayValue}`;
    return `${label}${selection} (options: ${shown}${rest})`;
  }
  return `${label}: ${displayValue}`;
}

/** Structure only — component, plus a count of whatever bulk content it holds.
 *  What a section is beats what it contains when the budget runs out. */
function summariseSection(section: { component: string; props: Record<string, unknown> }): string {
  const counts: string[] = [];
  for (const [key, value] of Object.entries(section.props)) {
    if (Array.isArray(value) && value.length > 0) {
      counts.push(`${value.length} ${key}`);
    }
  }
  return counts.length > 0 ? `${section.component} (${counts.join(', ')})` : section.component;
}

function readFields(props: Record<string, unknown>): ProjectedField[] {
  const fields = props['fields'];
  if (!Array.isArray(fields)) {
    return [];
  }
  return fields.filter((field): field is ProjectedField => isRecord(field));
}

function readOptions(options: unknown): Array<{ value: unknown; label: string }> {
  if (!Array.isArray(options)) {
    return [];
  }
  const choices: Array<{ value: unknown; label: string }> = [];
  for (const option of options) {
    if (typeof option === 'string') {
      choices.push({ value: option, label: option });
    } else if (isRecord(option) && typeof option['label'] === 'string') {
      choices.push({ value: option['value'], label: option['label'] });
    }
  }
  return choices;
}

function formatValue(value: unknown): string {
  if (value === undefined || value === null || value === '') {
    return '(empty)';
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '(set)';
}
