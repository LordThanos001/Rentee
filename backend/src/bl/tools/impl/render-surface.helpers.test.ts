import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  buildSurfaceEvents,
  mergeSeedIntoUiState,
  splitToolInput,
} from './render-surface.helpers.ts';
import type { ComponentContract } from '../../../../vendor/agentplace-a2ui/contract-schema.ts';
import { createSectionStackContract } from '../../builtin-catalog/section-stack.ts';

/** Fixture contracts — the helpers are contract-agnostic platform code and
 *  must not depend on the agent zone. */
const CATALOG_FIXTURE: ComponentContract = {
  component: 'Catalog',
  purpose: 'Fixture list screen.',
  props: {
    title: { type: 'string', description: 'Heading' },
    services: {
      type: 'array',
      required: true,
      items: {
        id: { type: 'string', required: true, description: 'Row id' },
        name: { type: 'string', required: true, description: 'Row name' },
      },
      description: 'The rows',
    },
  },
  publishes: {},
  actions: {},
};

const CARD_FIXTURE: ComponentContract = {
  component: 'Card',
  purpose: 'Fixture card screen.',
  props: {
    question: { type: 'string', required: true, description: 'Question' },
    answer: { type: 'string', description: 'Answer' },
    canAnswer: { type: 'boolean', description: 'Answerable' },
  },
  publishes: {},
  actions: {},
};

describe('derived fallback projection', () => {
  it('a contract with no fallbackTemplate still projects, without the model writing one', () => {
    const result = buildSurfaceEvents({
      surfaceId: 'screen-1',
      contract: CATALOG_FIXTURE,
      catalogId: 'fixture:catalog-v1',
      props: { title: 'Rows', services: ['a', 'b'], count: 2 },
    });

    assert.strictEqual(result.ok, true);
    if (!result.ok) {
      return;
    }
    assert.strictEqual(result.fallbackMarkdown, '# Rows\n- services: 2 items\n- count: 2');
  });

  it('the contract template wins over the derived floor', () => {
    const templated = { ...CATALOG_FIXTURE, fallbackTemplate: () => '# From the contract' };
    const result = buildSurfaceEvents({
      surfaceId: 'screen-1',
      contract: templated,
      catalogId: 'fixture:catalog-v1',
      props: { title: 'Rows', services: [] },
    });

    assert.strictEqual(result.ok, true);
    if (!result.ok) {
      return;
    }
    assert.strictEqual(result.fallbackMarkdown, '# From the contract');
  });

  it('gives contract fallbacks the committed session formatter', () => {
    const templated: ComponentContract = {
      ...CATALOG_FIXTURE,
      fallbackTemplate: (props, localization) =>
        localization?.format('fixture.rows', { count: (props.services as unknown[]).length }) ?? '',
    };
    const result = buildSurfaceEvents({
      surfaceId: 'screen-1',
      contract: templated,
      catalogId: 'fixture:catalog-v1',
      props: { services: ['a', 'b'] },
      localization: {
        format: (messageId, values) => `${messageId}: ${String(values?.count)} Zeilen`,
      },
    });

    assert.strictEqual(result.ok, true);
    if (result.ok) {
      assert.strictEqual(result.fallbackMarkdown, 'fixture.rows: 2 Zeilen');
    }
  });
});

describe('buildSurfaceEvents', () => {
  it('happy path: builds createSurface + updateComponents with the root node', () => {
    const result = buildSurfaceEvents({
      surfaceId: 'screen-1',
      toolCallId: 'render-call',
      contract: CATALOG_FIXTURE,
      catalogId: 'fixture:catalog-v1',
      props: { title: 'Rows', services: [] },
    });

    assert.strictEqual(result.ok, true);
    if (!result.ok) {
      return;
    }
    assert.strictEqual(result.events.length, 2);

    const [createEvent, updateEvent] = result.events;
    assert.strictEqual(createEvent?.name, 'agentplace.a2ui.createSurface');
    assert.deepStrictEqual(createEvent?.value, {
      surfaceId: 'screen-1',
      catalogId: 'fixture:catalog-v1',
      fallbackMarkdown: '# Rows\n- services: 0 items',
    });

    assert.strictEqual(updateEvent?.name, 'agentplace.a2ui.updateComponents');
    assert.deepStrictEqual(updateEvent?.value, {
      surfaceId: 'screen-1',
      toolCallId: 'render-call',
      components: [
        {
          title: 'Rows',
          services: [],
          id: 'root',
          component: 'Catalog',
        },
      ],
    });
  });

  it('missing required prop → ok:false with the validation problem', () => {
    const result = buildSurfaceEvents({
      surfaceId: 'x',
      contract: CATALOG_FIXTURE,
      catalogId: 'fixture:catalog-v1',
      props: {},
    });
    assert.strictEqual(result.ok, false);
    if (result.ok) {
      return;
    }
    assert.ok(result.error.includes('Missing required prop "services"'));
  });

  it('props with id/component keys do not break the root node (id/component win, spread last)', () => {
    const result = buildSurfaceEvents({
      surfaceId: 's1',
      contract: CARD_FIXTURE,
      catalogId: 'fixture:catalog-v1',
      props: { id: 'hijacked', component: 'Hijacked', question: 'q', answer: 'a', canAnswer: true },
    });
    assert.strictEqual(result.ok, true);
    if (!result.ok) {
      return;
    }
    const updateEvent = result.events[1];
    const value = updateEvent?.value as { components: Array<Record<string, unknown>> };
    assert.deepStrictEqual(value.components[0], {
      question: 'q',
      answer: 'a',
      canAnswer: true,
      id: 'root',
      component: 'Card',
    });
  });
});

describe('splitToolInput', () => {
  it('divides a flat tool input into surfaceId/props/dataModel', () => {
    const result = splitToolInput(CATALOG_FIXTURE, {
      surfaceId: 'screen-1',
      title: 'Rows',
      services: [{ id: 'row-1', name: 'Row' }],
      dataModel: { choices: ['A'] },
      notAContractProp: 'ignored-by-props',
    });

    assert.strictEqual(result.surfaceId, 'screen-1');
    assert.deepStrictEqual(result.props, {
      title: 'Rows',
      services: [{ id: 'row-1', name: 'Row' }],
    });
    assert.deepStrictEqual(result.dataModel, { choices: ['A'] });
  });

  it('missing dataModel → undefined; missing surfaceId → empty string', () => {
    const result = splitToolInput(CARD_FIXTURE, { question: 'q' });
    assert.strictEqual(result.surfaceId, '');
    assert.strictEqual(result.dataModel, undefined);
    assert.deepStrictEqual(result.props, { question: 'q' });
  });

  it('obsolete shared arguments go nowhere, including props and state seeds', () => {
    const result = splitToolInput(CARD_FIXTURE, {
      surfaceId: 's-1',
      voiceSummary: 'A stale caller may still send this.',
      chips: ['Continue'],
    });
    assert.deepStrictEqual(result, { surfaceId: 's-1', props: {}, dataModel: undefined });
  });

  it('ignores a legacy chips arg', () => {
    const result = splitToolInput(CARD_FIXTURE, { surfaceId: 's-1', chips: ['Continue'] });
    assert.deepStrictEqual(result, { surfaceId: 's-1', props: {}, dataModel: undefined });
  });
});

describe('splitToolInput — stray unicode escapes', () => {
  it('decodes \\uXXXX sequences left in surface-bound strings, at any depth', () => {
    const result = splitToolInput(CATALOG_FIXTURE, {
      surfaceId: 'screen-1',
      title: '3 homes in Birmingham from \\u00a3220 to \\u00a3310 a week',
      services: [{ id: 'row-1', name: 'from \\u00a3233.31/week' }],
      dataModel: { note: 'save \\u20ac5' },
    });

    assert.strictEqual(result.props['title'], '3 homes in Birmingham from £220 to £310 a week');
    assert.deepStrictEqual(result.props['services'], [{ id: 'row-1', name: 'from £233.31/week' }]);
    assert.deepStrictEqual(result.dataModel, { note: 'save €5' });
  });

  it('leaves already-decoded text and non-string values untouched', () => {
    const result = splitToolInput(CATALOG_FIXTURE, {
      surfaceId: 'screen-1',
      title: 'from £220 to £310 a week',
      services: [{ id: 'row-1', name: 'Bridge Street', rooms: 5, featured: true }],
    });

    assert.strictEqual(result.props['title'], 'from £220 to £310 a week');
    assert.deepStrictEqual(result.props['services'], [
      { id: 'row-1', name: 'Bridge Street', rooms: 5, featured: true },
    ]);
  });

  it('decodes surrogate pairs and leaves lone surrogates as written', () => {
    const result = splitToolInput(CARD_FIXTURE, {
      question: 'Booked \\ud83c\\udf89 — lone \\ud83c stays',
    });

    assert.strictEqual(result.props['question'], 'Booked 🎉 — lone \\ud83c stays');
  });

  it('leaves invalid hex and backslash-preceded sequences as written', () => {
    const result = splitToolInput(CARD_FIXTURE, {
      question: 'literal \\\\u00a3 and bad \\uZZZZ stay',
    });

    assert.strictEqual(result.props['question'], 'literal \\\\u00a3 and bad \\uZZZZ stay');
  });
});

describe('mergeSeedIntoUiState', () => {
  it('routes pointer-form keys to the uiState root and bare keys under the surface', () => {
    const result = mergeSeedIntoUiState({ existing: 1 }, 'menu-page', {
      '/nav': [{ label: 'Menu', intent: 'Show the menu' }],
      selectedDate: '2026-07-09',
    });
    assert.deepStrictEqual(result.nav, [{ label: 'Menu', intent: 'Show the menu' }]);
    assert.deepStrictEqual(result.surfaces, { 'menu-page': { selectedDate: '2026-07-09' } });
    assert.strictEqual(result.existing, 1);
  });

  it('preserves existing surface values while initializing missing ones', () => {
    const current = { surfaces: { other: { a: 1 }, 'menu-page': { stale: true } } };
    const result = mergeSeedIntoUiState(current, 'menu-page', { fresh: true });
    assert.deepStrictEqual(result.surfaces, {
      other: { a: 1 },
      'menu-page': { stale: true, fresh: true },
    });
  });

  it('updates root data without clearing any surface values', () => {
    const current = { surfaces: { booking: { email: 'visitor@example.com' } } };
    const result = mergeSeedIntoUiState(current, 'booking', { '/appContext': { locale: 'en' } });
    assert.deepStrictEqual(result, { ...current, appContext: { locale: 'en' } });
    assert.deepStrictEqual(current, {
      surfaces: { booking: { email: 'visitor@example.com' } },
    });
  });

  it('initializes nested missing defaults without replacing cleared or falsy values', () => {
    const values = { form: { name: '', consent: false, guests: 0, date: null, choices: [] } };
    const result = mergeSeedIntoUiState({ surfaces: { booking: values } }, 'booking', {
      form: {
        name: 'Model default',
        consent: true,
        guests: 2,
        date: 'Tomorrow',
        choices: ['A'],
        email: '',
      },
    });
    assert.deepStrictEqual(result.surfaces, {
      booking: { form: { ...values.form, email: '' } },
    });
  });

  it('does not let pointer-form defaults bypass surface value preservation', () => {
    const current = { surfaces: { booking: { form: { email: 'visitor@example.com' } } } };
    for (const seed of [
      { '/surfaces/booking/form/email': 'Model default' },
      { '/surfaces/booking': { form: { email: 'Model default' } } },
      { '/surfaces': {} },
      { '/': { appContext: {} } },
    ]) {
      assert.deepStrictEqual(
        mergeSeedIntoUiState(current, 'booking', seed).surfaces,
        current.surfaces,
      );
    }
  });

  it('handles a non-record current document', () => {
    const result = mergeSeedIntoUiState(null, 's1', { '/appContext': { locale: 'en' }, k: 'v' });
    assert.deepStrictEqual(result, { appContext: { locale: 'en' }, surfaces: { s1: { k: 'v' } } });
  });

  it('repeated seeds are idempotent and keep other surfaces and root data', () => {
    const current = { nav: ['Home'], surfaces: { other: { selected: 'A' } } };
    const seed = { form: { email: '', choices: ['A', 'B'] }, '/appContext': { locale: 'en' } };
    const first = mergeSeedIntoUiState(current, 'booking', seed);
    assert.deepStrictEqual(mergeSeedIntoUiState(first, 'booking', seed), first);
    assert.deepStrictEqual(first, {
      ...current,
      surfaces: { ...current.surfaces, booking: { form: seed.form } },
      appContext: { locale: 'en' },
    });
  });
});

describe('contract hooks in buildSurfaceEvents', () => {
  const HOOKED_FIXTURE: ComponentContract = {
    component: 'Hooked',
    purpose: 'Hook fixture.',
    props: { title: { type: 'string', description: 'Title' } },
    publishes: {},
    actions: {},
    validateProps: (props) => (props.title === 'bad' ? ['title is bad.'] : []),
    compose: (props) => [
      { id: 'root', component: 'Column', children: ['s0'] },
      { id: 's0', component: 'Text', text: String(props.title ?? '') },
    ],
  };

  it('validateProps problems fail the build alongside standard validation', () => {
    const result = buildSurfaceEvents({
      surfaceId: 'x',
      contract: HOOKED_FIXTURE,
      catalogId: 'fixture:catalog-v1',
      props: { title: 'bad' },
    });
    assert.strictEqual(result.ok, false);
    assert.ok(result.ok === false && result.error.includes('title is bad.'));
  });

  it('compose replaces the single-root default with the returned node list', () => {
    const result = buildSurfaceEvents({
      surfaceId: 'x',
      contract: HOOKED_FIXTURE,
      catalogId: 'fixture:catalog-v1',
      props: { title: 'Hello' },
    });
    assert.strictEqual(result.ok, true);
    if (result.ok) {
      const update = result.events[1];
      assert.deepStrictEqual(update?.value, {
        surfaceId: 'x',
        components: [
          { id: 'root', component: 'Column', children: ['s0'] },
          { id: 's0', component: 'Text', text: 'Hello' },
        ],
      });
    }
  });
});

describe('buildSurfaceEvents — complete composition', () => {
  const prose: ComponentContract = {
    component: 'Prose',
    purpose: 'Fixture prose section.',
    props: { markdown: { type: 'string', required: true, description: 'Body' } },
    fallbackTemplate: (props) => String(props.markdown ?? ''),
  };
  const signup: ComponentContract = {
    component: 'Signup',
    purpose: 'Fixture input section.',
    props: { title: { type: 'string', required: true, description: 'Title' } },
    publishes: { '/signup/email': { valueType: 'string' } },
    fallbackTemplate: (props) => String(props.title),
  };

  it('projects only the supplied composition, including input sections only when requested', () => {
    const contract = createSectionStackContract({ Prose: prose, Signup: signup });
    for (const includeForm of [true, false, true]) {
      const sections = [{ component: 'Prose', props: { markdown: 'Answer' } }];
      const props = {
        sections: includeForm
          ? [...sections, { component: 'Signup', props: { title: 'Contact details' } }]
          : sections,
      };
      const result = buildSurfaceEvents({
        contract,
        catalogId: 'fixture:v1',
        surfaceId: 'screen-1',
        props,
      });
      if (result.ok === false) {
        assert.fail(result.error);
      }
      assert.strictEqual(result.fallbackMarkdown.includes('Contact details'), includeForm);
      assert.strictEqual(
        JSON.stringify(result.events).includes('"component":"Signup"'),
        includeForm,
      );
    }
  });
});
