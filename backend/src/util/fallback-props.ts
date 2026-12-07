import { isRecord } from './type-guards.ts';

/** Read display text, optionally from a saved legacy key. An explicit canonical value wins. */
export function text(props: Record<string, unknown>, key: string, legacyKey?: string): string {
  const value = key in props || !legacyKey ? props[key] : props[legacyKey];
  return typeof value === 'string' ? value : '';
}

export function records(props: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const value = props[key];
  return Array.isArray(value) ? value.filter(isRecord) : [];
}
