/**
 * Registry-assembly of the two surface-contract sets. Shadowing rule: an
 * agent-zone contract with a builtin's component name replaces the builtin —
 * agents that authored a component before the platform shipped a twin keep
 * their own version across template upgrades. SectionStack is instantiated
 * here (not statically) so its section enum spans BOTH contract sets.
 */
import type { ComponentContract } from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { SECTION_STACK_NAME, createSectionStackContract } from './section-stack.ts';

export interface SurfaceContractSets {
  agentContracts: Record<string, ComponentContract>;
  builtinContracts: Record<string, ComponentContract>;
}

export function assembleSurfaceContracts(
  agentContracts: Record<string, ComponentContract>,
  builtinContracts: Record<string, ComponentContract>,
): SurfaceContractSets {
  const effectiveBuiltins: Record<string, ComponentContract> = {};
  for (const [name, contract] of Object.entries(builtinContracts)) {
    if (!(name in agentContracts)) {
      effectiveBuiltins[name] = contract;
    }
  }
  if (!(SECTION_STACK_NAME in agentContracts)) {
    effectiveBuiltins[SECTION_STACK_NAME] = createSectionStackContract({
      ...agentContracts,
      ...effectiveBuiltins,
    });
  }
  return { agentContracts, builtinContracts: effectiveBuiltins };
}

/**
 * Every component a `RenderSurface` section may name: agent contracts shadow builtins of the
 * same name, and the section stack itself is excluded because stacks do not nest.
 */
export function sectionCatalog(sets: SurfaceContractSets): Record<string, ComponentContract> {
  const catalog = { ...sets.builtinContracts, ...sets.agentContracts };
  delete catalog[SECTION_STACK_NAME];
  return catalog;
}
