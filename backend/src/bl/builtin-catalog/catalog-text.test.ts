import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CHART } from './chart.ts';
import { FORM } from './form.ts';
import { TEXT_BLOCK } from './text-block.ts';
import {
  catalogText,
  compactComponentSpec,
  componentIndexLine,
  renderCatalogMode,
} from './catalog-text.ts';

describe('catalog text', () => {
  it('lists every prop with type, enum and required marker', () => {
    const text = compactComponentSpec(CHART);
    assert.match(text, /^### Chart\n/);
    assert.match(text, /- chartType: bar\|line\|area\|pie \(required\)/);
    assert.match(text, /\n- series: array of objects/);
    assert.match(text, /\n {2}- label: string/);
  });

  it('shows the enum and required marker of object item props in full mode', () => {
    const text = catalogText({ Form: FORM }, 'full');
    assert.match(text, /\n- fields: array of objects \(required\)/);
    assert.match(text, /\n {2}- kind: text\|email\|phone\|choice\|note \(required\) — /);
  });

  it('index mode carries one line per component and no prop lines', () => {
    const text = catalogText({ Chart: CHART, TextBlock: TEXT_BLOCK }, 'index');
    assert.equal(text.split('\n').filter((line) => line.startsWith('- ')).length, 2);
    assert.ok(!text.includes('chartType'));
    assert.equal(componentIndexLine(CHART).startsWith('- Chart: '), true);
  });

  it('keeps a multi-line purpose without a period on one index line', () => {
    const contract = { ...CHART, purpose: 'Plots numbers\n  across   categories\nover time' };
    assert.equal(
      componentIndexLine(contract),
      '- Chart: Plots numbers across categories over time',
    );
  });

  it('orders by code unit, not locale', () => {
    const lower = { ...CHART, component: 'alpha' };
    const upper = { ...CHART, component: 'Zeta' };
    const text = catalogText({ alpha: lower, Zeta: upper }, 'index');
    assert.ok(text.indexOf('- Zeta:') < text.indexOf('- alpha:'));
  });

  it('full mode carries every component spec in name order', () => {
    const text = catalogText({ TextBlock: TEXT_BLOCK, Chart: CHART }, 'full');
    assert.ok(text.indexOf('### Chart') < text.indexOf('### TextBlock'));
  });

  it('is deterministic', () => {
    assert.equal(catalogText({ Chart: CHART }, 'full'), catalogText({ Chart: CHART }, 'full'));
  });

  it('reads the mode strictly', () => {
    assert.equal(renderCatalogMode('index'), 'index');
    assert.equal(renderCatalogMode(undefined), 'full');
    assert.equal(renderCatalogMode('INDEX'), 'full');
  });
});
