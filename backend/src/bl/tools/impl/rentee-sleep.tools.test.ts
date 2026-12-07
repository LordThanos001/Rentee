import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SearchSleepProductsTool,
  SuggestSleepAccessoriesTool,
  PrepareCustomerHandoffTool,
} from './rentee-sleep.tools.ts';
import type { ToolExecuteContext, ToolModel } from '../../agent/agent-library.ts';

const ctx = {} as ToolExecuteContext;
const output = async <T>(tool: ToolModel<T>, input: T) => {
  const result = await tool.execute(input, ctx);
  return JSON.parse(String(result.output ?? '{}'));
};

describe('Rentee sleep-shopping tools', () => {
  it('returns a grounded catalogue shortlist with dated starting-price disclosure', async () => {
    const result = await output(new SearchSleepProductsTool(), { action: 'search', sleepsHot: true });
    assert.equal(result.label, 'Saatva public catalogue · independent concept shortlist');
    assert.ok(result.products.length > 0);
    assert.ok(result.products.every((p: { url: string; matchReasons: string[] }) => p.url.startsWith('https://www.saatva.com/') && Array.isArray(p.matchReasons)));
    assert.match(result.dataSource, /reference snapshots/);
  });

  it('filters by selected size and budget ceiling', async () => {
    const result = await output(new SearchSleepProductsTool(), { action: 'search', mattressSize: 'Split Cal King', budgetMax: 1500 });
    assert.ok(result.products.every((p: { sizeOptions: string[]; priceFrom: number }) => p.sizeOptions.includes('Split Cal King') && p.priceFrom <= 1500));
  });

  it('retrieves a product by stable ID', async () => {
    const result = await output(new SearchSleepProductsTool(), { action: 'detail', productId: 'classic' });
    assert.equal(result.product.name, 'Saatva Classic');
    assert.equal(result.product.priceFrom, 1449);
  });

  it('compares only requested product IDs', async () => {
    const result = await output(new SearchSleepProductsTool(), { action: 'compare', productIds: ['classic', 'latex-hybrid'] });
    assert.equal(result.products.length, 2);
    assert.match(result.comparisonNote, /not personalized or medical recommendations/);
  });

  it('returns accessory categories with official-site links and no invented prices', async () => {
    const result = await output(new SuggestSleepAccessoriesTool(), { category: 'foundations', mattressSize: 'Queen', bedBase: 'slatted' });
    assert.equal(result.suggestions.length, 1);
    assert.equal(result.suggestions[0].category, 'foundations');
    assert.match(result.suggestions[0].url, /^https:\/\/www\.saatva\.com\//);
    assert.match(result.note, /Confirm exact dimensions/);
  });

  it('prepares a purchase handoff with the official product URL and no false submission claim', async () => {
    const result = await output(new PrepareCustomerHandoffTool(), {
      intent: 'purchase',
      productId: 'classic',
      mattressSize: 'Queen',
    });
    assert.equal(result.status, 'draft_prepared_not_submitted');
    assert.equal(result.destinationUrl, 'https://www.saatva.com/mattresses/saatva-classic/');
    assert.match(result.enquiryDraft, /CUSTOMER ENQUIRY DRAFT — NOT SUBMITTED/);
    assert.match(result.privacyDisclosure, /has not sent it to Saatva/);
  });

  it('includes contact information only when explicit consent is supplied', async () => {
    const tool = new PrepareCustomerHandoffTool();
    const withoutConsent = await output(tool, {
      intent: 'product_question',
      customerName: 'Sample Customer',
      contactEmail: 'customer@example.com',
      includeContactDetails: false,
    });
    assert.match(withoutConsent.enquiryDraft, /Name: Sample Customer/);
    assert.doesNotMatch(withoutConsent.enquiryDraft, /customer@example.com/);
    const withConsent = await output(tool, {
      intent: 'product_question',
      customerName: 'Sample Customer',
      contactEmail: 'customer@example.com',
      includeContactDetails: true,
    });
    assert.match(withConsent.enquiryDraft, /customer@example.com/);
  });

  it('routes showroom enquiries to the official location finder', async () => {
    const result = await output(new PrepareCustomerHandoffTool(), { intent: 'showroom' });
    assert.equal(result.destinationUrl, 'https://www.saatva.com/locations/');
    assert.equal(result.destinationLabel, 'Official showroom locator');
  });
});
