import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildPresentationContract } from './presentation-contract.ts';
import type { SiteConfig } from './site-config.ts';

function siteCfg(brandName: string): SiteConfig {
  return {
    brandName,
    appearance: 'light',
  };
}

describe('buildPresentationContract', () => {
  it('substitutes the configured brand without changing the shared contract', () => {
    const before = buildPresentationContract(siteCfg('BRAND_A'));
    const after = buildPresentationContract(siteCfg('BRAND_B'));
    assert.ok(before.includes('BRAND_A'));
    assert.equal(after, before.replaceAll('BRAND_A', 'BRAND_B'));
  });

  it('keeps the presentation envelope intact for the runtime consumer', () => {
    const lines = buildPresentationContract(siteCfg('Test Co')).split('\n');
    assert.equal(lines[0], '<presentation>');
    assert.equal(lines.at(-1), '</presentation>');
  });
});
