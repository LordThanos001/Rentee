/**
 * Client registries are read from source because the test runner cannot load the
 * `.tsx` components they import.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_SURFACE_CONTRACTS } from '../../../../../agent-dev-server/src/surfaces/index.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLIENT_ROOT = join(__dirname, '..', '..', '..', '..');
const SERVER_ROOT = join(CLIENT_ROOT, '..', 'agent-dev-server', 'src');

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

/** `component: 'Name'` occurrences in a server contract source file. */
function contractNames(filePath: string): string[] {
  const source = stripComments(readFileSync(filePath, 'utf-8'));
  return [...source.matchAll(/component:\s*'([A-Za-z0-9]+)'/g)].map((match) => match[1]);
}

/** Registry keys of a `Record<string, FC<...>>` object literal export. */
function registryKeys(filePath: string, exportName: string): string[] {
  const source = stripComments(readFileSync(filePath, 'utf-8'));
  const start = source.indexOf(exportName);
  assert.notEqual(start, -1, `${exportName} not found in ${filePath}`);
  const open = source.indexOf('{', start);
  const close = source.indexOf('}', open);
  const body = source.slice(open + 1, close);
  return [...body.matchAll(/(?:^|[,{]\s*|\n\s*)([A-Za-z0-9]+)\s*[,:}]/g)]
    .map((match) => match[1])
    .filter((key) => /^[A-Z]/.test(key));
}

describe('surface catalog contract↔component pairing', () => {
  it('builtin contracts and client builtin components match by name', () => {
    const contractDir = join(SERVER_ROOT, 'bl', 'builtin-catalog');
    const serverNames = new Set(
      readdirSync(contractDir)
        .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
        .flatMap((file) => contractNames(join(contractDir, file))),
    );
    const clientKeys = new Set(
      registryKeys(
        join(CLIENT_ROOT, 'src', 'app', 'lib', 'a2ui', 'builtin-catalog', 'index.ts'),
        'BUILTIN_SURFACE_COMPONENTS',
      ),
    );
    assert.deepStrictEqual(
      [...serverNames].sort(),
      [...clientKeys].sort(),
      'builtin contract names and client component registry keys must match 1:1',
    );
  });

  it('agent contracts all have client components (agent zone)', () => {
    const clientKeys = new Set(
      registryKeys(
        join(CLIENT_ROOT, 'src', 'app', 'agent', 'surfaces', 'index.ts'),
        'AGENT_SURFACE_COMPONENTS',
      ),
    );
    const unpaired = Object.keys(AGENT_SURFACE_CONTRACTS).filter((name) => !clientKeys.has(name));
    assert.deepStrictEqual(
      unpaired,
      [],
      'agent contracts with no client component registered under the same name',
    );
  });
});
