import type {
  ComponentContract,
  PropSpec,
} from '../../../vendor/agentplace-a2ui/contract-schema.ts';

/**
 * Repairs two unambiguous encodings models use for a contract's declared props, before
 * validation:
 * - an `array` prop sent as a JSON string that parses to a non-empty array becomes that array,
 *   including after closing an element object the model left open (see
 *   `closeObjectsBeforeSiblings`);
 * - a string `enum` prop sent as a number or boolean whose text is one of the enum values
 *   becomes that string (`columns: 2` → `'2'`).
 *
 * Anything else is returned untouched, so validation still reports it. Only top-level declared
 * props are read; undeclared keys pass through.
 */
export function normalizeContractProps(
  contract: ComponentContract,
  props: Record<string, unknown>,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...props };
  for (const [name, spec] of Object.entries(contract.props)) {
    if (name in props) {
      normalized[name] = normalizePropValue(spec, props[name]);
    }
  }
  return normalized;
}

function normalizePropValue(spec: PropSpec, value: unknown): unknown {
  if (spec.type === 'array' && typeof value === 'string') {
    return parseNonEmptyArray(value) ?? value;
  }
  if (
    spec.type === 'string' &&
    spec.enum &&
    (typeof value === 'number' || typeof value === 'boolean') &&
    spec.enum.includes(String(value))
  ) {
    return String(value);
  }
  return value;
}

function parseNonEmptyArray(text: string): unknown[] | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('[')) {
    return null;
  }
  const parsed = parseJson(trimmed) ?? parseJson(closeObjectsBeforeSiblings(trimmed));
  return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
}

function parseJson(text: string | null): unknown {
  if (text === null) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Repairs one recurring model slip in a stringified array of objects: an element closes its
 * nested object but not itself, so the next element starts where a property name belongs
 * (`[{"a":{…},{"a":…}]`). Each `{` found after a comma in key position of an object that is
 * itself an array element closes that object before the comma. Returns null when there is nothing of that shape to repair; the caller still
 * requires the result to be valid JSON, so a truncated or otherwise broken value stays refused.
 */
function closeObjectsBeforeSiblings(text: string): string | null {
  const open: string[] = [];
  let output = '';
  let inString = false;
  let escaped = false;
  let expectingKey = false;
  let commaAt = -1;
  let repaired = false;
  for (const char of text) {
    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (/\s/.test(char)) {
      output += char;
      continue;
    }
    if (expectingKey && char === '{' && commaAt >= 0 && open.at(-2) === '[') {
      output = `${output.slice(0, commaAt)}}${output.slice(commaAt)}`;
      open.pop();
      repaired = true;
    }
    expectingKey = false;
    if (char === '"') {
      inString = true;
    } else if (char === '{' || char === '[') {
      open.push(char);
      expectingKey = char === '{';
      commaAt = -1;
    } else if (char === '}' || char === ']') {
      open.pop();
    } else if (char === ',') {
      expectingKey = open.at(-1) === '{';
      commaAt = output.length;
    }
    output += char;
  }
  return repaired ? output : null;
}
