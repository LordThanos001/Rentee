import { describe, it } from 'node:test';
import assert from 'node:assert';
import { SECTION_STACK_NAME, createSectionStackContract, sectionNodeId } from './section-stack.ts';
import { BUILTIN_SURFACE_CONTRACTS } from './index.ts';
import { ITEM_BOARD } from './__fixtures__/item-board.ts';
import {
  contractToFlatToolSchema,
  isSinglePropSpec,
  type ComponentContract,
} from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { assertProviderSafeToolSchema } from '../tools/impl/schema-dialect-guards.ts';
import { buildSurfaceEvents } from '../tools/impl/render-surface.helpers.ts';
import {
  reduceSurfaceEvent,
  type ReducedSurface,
} from '../../../vendor/agentplace-a2ui/surface-reduction.ts';
import { resolveSurface } from '../../../vendor/agentplace-a2ui/walker.ts';
import { sectionsOnScreen } from '../../ws/surface-carry-forward.ts';

const AGENT_FIXTURE: ComponentContract = {
  component: 'ProseFixture',
  purpose: 'Prose fixture.',
  props: { title: { type: 'string', description: 'Title' } },
  fallbackTemplate: (props) => `## ${String(props.title ?? '')}`,
};

function stack(): ComponentContract {
  return createSectionStackContract({
    ProseFixture: AGENT_FIXTURE,
    ...BUILTIN_SURFACE_CONTRACTS,
  });
}

function validTableProps(): Record<string, unknown> {
  return {
    title: 'Prices',
    columns: [
      { header: 'Service', accessor: 's' },
      { header: 'Price', accessor: 'p' },
    ],
    rows: [['Tune-up', '$80']],
  };
}

describe('createSectionStackContract', () => {
  it('describes the atomic-versus-progressive boundary to the model', () => {
    const purpose = stack().purpose;

    assert.match(purpose, /independently useful components/);
    assert.match(purpose, /ONE surface/);
    assert.match(purpose, /one tightly coupled contract/);
    assert.match(purpose, /live viewer/);
    assert.match(purpose, /supported growing prose can appear/);
    assert.doesNotMatch(purpose, /Use whenever the visitor should see more than one block/);
  });

  it('derives the section enum from sub-contracts, excluding itself', () => {
    const withSelf = createSectionStackContract({
      ProseFixture: AGENT_FIXTURE,
      [SECTION_STACK_NAME]: stack(),
    });
    const schema = contractToFlatToolSchema(withSelf);
    const sections = (schema.properties as Record<string, Record<string, unknown>>).sections;
    const items = sections.items as { properties: Record<string, Record<string, unknown>> };
    assert.deepStrictEqual(items.properties.component.enum, ['ProseFixture']);
  });

  it('generates a provider-safe RenderSectionStack schema', () => {
    assertProviderSafeToolSchema(contractToFlatToolSchema(stack()), 'RenderSectionStack');
  });

  it('rejects unknown components, nesting, empty stacks, and bad section props', () => {
    const contract = stack();
    assert.ok(contract.validateProps?.({ sections: [] })[0]);
    assert.ok(
      contract
        .validateProps?.({ sections: [{ component: 'Nope', props: {} }] })
        .some((p) => p.includes('unknown component "Nope"')),
    );
    assert.ok(
      contract
        .validateProps?.({ sections: [{ component: SECTION_STACK_NAME, props: {} }] })
        .some((p) => p.includes('cannot nest')),
    );
    assert.ok(
      contract
        .validateProps?.({ sections: [{ component: 'Table', props: {} }] })
        .some((p) => p.includes('Table')),
    );
  });

  it('teaches the expected props after a section with problems', () => {
    const problems =
      stack().validateProps?.({
        sections: [{ component: 'Chart', props: { chartType: 'pie' } }],
      }) ?? [];
    const last = problems.at(-1) ?? '';
    assert.match(last, /### Chart/);
    assert.match(last, /- series:/);
  });

  it('teaches each failing component once, however many of its sections fail', () => {
    const problems =
      stack().validateProps?.({
        sections: [
          { component: 'Chart', props: { chartType: 'pie' } },
          { component: 'Chart', props: { chartType: 'bar' } },
        ],
      }) ?? [];
    assert.equal(problems.filter((p) => p.startsWith('Expected props:')).length, 1);
    assert.ok(problems.some((p) => p.startsWith('Section 2 (Chart)')));
  });

  it('lists the valid components for an unknown one', () => {
    const problems =
      stack().validateProps?.({ sections: [{ component: 'Nope', props: {} }] }) ?? [];
    assert.ok(problems.some((p) => p.includes('Valid: ProseFixture, ') && p.includes('Chart')));
  });

  it('never names a render tool in its model-facing text', () => {
    const contract = stack();
    const sections = contract.props.sections;
    const items = sections?.items && !isSinglePropSpec(sections.items) ? sections.items : {};
    for (const text of [contract.purpose, sections?.description, items.props?.description]) {
      assert.doesNotMatch(text ?? '', /Render[A-Z]/);
    }
  });

  it('rejects two sections that publish the same pointer (state-key collision)', () => {
    const contract = stack();
    const form = {
      component: 'Form',
      props: { fields: [{ id: 'email', label: 'Email', kind: 'email' }] },
    };
    const problems = contract.validateProps?.({ sections: [form, form] }) ?? [];
    assert.ok(problems.some((p) => p.includes('already written by')));
  });

  it('allows two non-publishing sections of the same kind (two Tables)', () => {
    const contract = stack();
    const table = { component: 'Table', props: validTableProps() };
    assert.deepStrictEqual(contract.validateProps?.({ sections: [table, table] }), []);
  });

  it('allows a section contract that omits publishes and actions', () => {
    const contract = stack();
    const prose = { component: 'ProseFixture', props: { title: 'Read only' } };
    assert.deepStrictEqual(contract.validateProps?.({ sections: [prose] }), []);
    assert.strictEqual(contract.pendingAction?.({ sections: [prose] }), null);
  });

  it('composes sections into a Column-rooted adjacency list with identity-bearing ids', () => {
    const contract = stack();
    const nodes = contract.compose?.({
      sections: [
        { component: 'ProseFixture', props: { title: 'Hi' } },
        { component: 'Table', props: validTableProps() },
      ],
    });
    assert.deepStrictEqual(nodes?.[0], {
      id: 'root',
      component: 'Column',
      children: ['ProseFixture-0', 'Table-0'],
    });
    assert.strictEqual(nodes?.[1]?.component, 'ProseFixture');
    assert.strictEqual(nodes?.[1]?.id, 'ProseFixture-0');
    assert.strictEqual(nodes?.[2]?.component, 'Table');
    assert.strictEqual(nodes?.[2]?.id, 'Table-0');
  });

  it('REGRESSION: a Table keeps its id when a section is inserted above it', () => {
    const withoutProse = stack().compose?.({
      sections: [{ component: 'Table', props: validTableProps() }],
    });
    const withProse = stack().compose?.({
      sections: [
        { component: 'ProseFixture', props: { title: 'An answer' } },
        { component: 'Table', props: validTableProps() },
      ],
    });
    assert.strictEqual(
      withProse?.[2]?.id,
      withoutProse?.[1]?.id,
      'inserting above must not renumber the section below — that remounts it and wipes input',
    );
  });

  it('sections cannot override id/component via props', () => {
    const nodes = stack().compose?.({
      sections: [
        { component: 'ProseFixture', props: { title: 'x', id: 'HACK', component: 'Evil' } },
      ],
    });
    assert.strictEqual(nodes?.[1]?.id, 'ProseFixture-0');
    assert.strictEqual(nodes?.[1]?.component, 'ProseFixture');
  });

  it('fallback delegates to sub-contract templates joined by ---', () => {
    const fallback = stack().fallbackTemplate?.({
      sections: [
        { component: 'ProseFixture', props: { title: 'Hello' } },
        { component: 'Table', props: validTableProps() },
      ],
    });
    assert.ok(fallback?.includes('## Hello'));
    assert.ok(fallback?.includes('\n\n---\n\n'));
    assert.ok(fallback?.includes('| Service | Price |'));
  });

  it('wire integration: buildSurfaceEvents output reduces and walks into the tree', () => {
    const contract = stack();
    const built = buildSurfaceEvents({
      surfaceId: 'page-1',
      contract,
      catalogId: 'agentplace:builtin-v1',
      props: {
        sections: [
          { component: 'ProseFixture', props: { title: 'Hi' } },
          { component: 'Table', props: validTableProps() },
          { component: 'Table', props: validTableProps() },
        ],
      },
    });
    assert.strictEqual(built.ok, true);
    if (!built.ok) {
      return;
    }
    const surfaces = new Map<string, ReducedSurface>();
    for (const event of built.events) {
      reduceSurfaceEvent(surfaces, event.name, event.value);
    }
    const surface = surfaces.get('page-1');
    assert.ok(surface);
    const tree = resolveSurface(surface, {});
    assert.strictEqual(tree?.component, 'Column');
    assert.deepStrictEqual(
      tree?.children.map((child) => child.component),
      ['ProseFixture', 'Table', 'Table'],
    );
    assert.deepStrictEqual(tree?.danglingChildIds, []);
  });

  it('can change Render contracts and composition while retaining the same chart artifact', () => {
    const chart = BUILTIN_SURFACE_CONTRACTS.Chart;
    assert.ok(chart);
    const chartProps = {
      title: 'Studio attendance',
      description: 'Illustrative attendance, not actual bookings.',
      chartType: 'bar',
      categories: ['Morning', 'Afternoon'],
      series: [{ label: 'Visits', values: [80, 75] }],
    };
    const surfaces = new Map<string, ReducedSurface>();
    const apply = (contract: ComponentContract, props: Record<string, unknown>) => {
      const built = buildSurfaceEvents({
        surfaceId: 'attendance',
        contract,
        catalogId: 'agentplace:builtin-v1',
        props,
      });
      assert.ok(built.ok);
      for (const event of built.events) {
        reduceSurfaceEvent(surfaces, event.name, event.value);
      }
      const surface = surfaces.get('attendance');
      assert.ok(surface);
      assert.strictEqual(surfaces.size, 1);
      return resolveSurface(surface, {});
    };

    assert.strictEqual(apply(chart, chartProps)?.component, 'Chart');
    const explanation = {
      component: 'TextBlock',
      props: { title: '155 visits across both sessions', body: '80 in the morning and 75 after.' },
    };
    const composed = apply(stack(), {
      sections: [explanation, { component: 'Chart', props: chartProps }],
    });
    assert.strictEqual(composed?.component, 'Column');
    assert.deepStrictEqual(
      composed.children.map((node) => node.component),
      ['TextBlock', 'Chart'],
    );
    assert.deepStrictEqual(composed.children[1]?.props.series, chartProps.series);
    assert.strictEqual(composed.children[1]?.props.description, chartProps.description);

    const reordered = apply(stack(), {
      sections: [{ component: 'Chart', props: chartProps }, explanation],
    });
    assert.deepStrictEqual(
      reordered?.children.map((node) => node.component),
      ['Chart', 'TextBlock'],
    );
    assert.strictEqual(reordered.children[0]?.id, composed.children[1]?.id);
    assert.strictEqual(reordered.children[1]?.id, composed.children[0]?.id);

    const restored = apply(chart, chartProps);
    assert.strictEqual(restored?.component, 'Chart');
    assert.strictEqual(surfaces.get('attendance')?.components.size, 1);
    assert.deepStrictEqual(restored.props.series, chartProps.series);
    assert.strictEqual(restored.props.description, chartProps.description);
  });

  it('pendingAction finds an actionable child (not necessarily first)', () => {
    const contract = createSectionStackContract({
      ProseFixture: AGENT_FIXTURE,
      ActionFixture: {
        component: 'ActionFixture',
        purpose: 'Fixture with an explicit action.',
        props: {},
        actions: { continue: { context: {} } },
      },
    });
    const result = contract.pendingAction?.({
      sections: [
        { component: 'ProseFixture', props: { title: 'Hi' } },
        { component: 'ActionFixture', props: {} },
      ],
    });
    assert.deepStrictEqual(result, { component: 'ActionFixture', label: 'action fixture' });
  });

  it('pendingAction null for display-only stacks', () => {
    assert.strictEqual(
      stack().pendingAction?.({ sections: [{ component: 'Table', props: validTableProps() }] }),
      null,
    );
  });
});

describe('createSectionStackContract — composePartial (progressive streaming)', () => {
  it('streams its only text section before the section or body is complete', () => {
    const contract = stack();
    const input = { sections: [{ component: 'TextBlock', props: { body: 'Here is' } }] };
    const preview = contract.composePartial?.(input);
    assert.deepStrictEqual(preview?.nodes, [
      { id: 'root', component: 'Column', children: ['TextBlock-0'] },
      { id: 'TextBlock-0', component: 'TextBlock', body: 'Here is' },
    ]);
    assert.deepStrictEqual(contract.compose?.(input), preview?.nodes);
  });

  it('an empty or not-yet-started sections array yields only the root, no pending child', () => {
    const result = stack().composePartial?.({ sections: [] });
    assert.deepStrictEqual(result?.nodes, [{ id: 'root', component: 'Column', children: [] }]);
  });

  it('a section still being written shows nothing until a safe prop is readable', () => {
    const result = stack().composePartial?.({
      sections: [{ component: 'Image', props: { alt: 'A cat', src: 'https://exa' } }],
    });
    assert.deepStrictEqual(result?.nodes, [{ id: 'root', component: 'Column', children: [] }]);
  });

  it('a section without its own partial composer streams through the schema-driven one', () => {
    const result = stack().composePartial?.({
      sections: [{ component: 'ProseFixture', props: { title: 'Hi' } }],
    });
    assert.deepStrictEqual(result?.nodes, [
      { id: 'root', component: 'Column', children: ['ProseFixture-0'] },
      { id: 'ProseFixture-0', component: 'ProseFixture', title: 'Hi' },
    ]);
  });

  it('a section is complete once a later element has started; the later one streams its settled part', () => {
    const result = stack().composePartial?.({
      sections: [
        { component: 'ProseFixture', props: { title: 'Hi' } },
        { component: 'Table', props: validTableProps() },
      ],
    });
    const table = validTableProps();
    assert.deepStrictEqual(result?.nodes, [
      { id: 'root', component: 'Column', children: ['ProseFixture-0', 'Table-0'] },
      { title: 'Hi', id: 'ProseFixture-0', component: 'ProseFixture' },
      { id: 'Table-0', component: 'Table', columns: table.columns },
    ]);
  });

  it('a streamed section takes the node id its final render will have', () => {
    const writing = {
      sections: [
        { component: 'Table', props: validTableProps() },
        { component: 'Table', props: { highlight: 'More', columns: validTableProps().columns } },
      ],
    };
    const partial = stack().composePartial?.(writing);
    const final = stack().compose?.(writing);
    assert.deepStrictEqual(
      partial?.nodes.map((node) => node.id),
      final?.map((node) => node.id),
    );
  });

  it('a Form being written keeps the identity-keyed id of its final render', () => {
    const fields = [
      { id: 'name', label: 'Name', kind: 'text' },
      { id: 'email', label: 'Email', kind: 'email' },
    ];
    const partial = stack().composePartial?.({
      sections: [{ component: 'Form', props: { fields, draftLabel: 'Con' } }],
    });
    const final = stack().compose?.({
      sections: [{ component: 'Form', props: { fields, draftLabel: 'Contact' } }],
    });
    assert.strictEqual(partial?.nodes[1]?.id, final?.[1]?.id);
    assert.deepStrictEqual(partial?.nodes[1]?.fields, fields);
  });

  it('a section with no component yet blocks completeness even if a later element started', () => {
    const result = stack().composePartial?.({
      sections: [
        { component: '', props: {} },
        { component: 'Table', props: validTableProps() },
      ],
    });
    assert.deepStrictEqual(result?.nodes, [{ id: 'root', component: 'Column', children: [] }]);
  });

  it('multiple complete sections accumulate in order', () => {
    const result = stack().composePartial?.({
      sections: [
        { component: 'ProseFixture', props: { title: 'A' } },
        { component: 'Table', props: validTableProps() },
        { component: 'ProseFixture', props: { title: 'still writing' } },
      ],
    });
    assert.deepStrictEqual(
      result?.nodes.map((n) => n.id),
      ['root', 'ProseFixture-0', 'Table-0', 'ProseFixture-1'],
    );
  });
});

describe('createSectionStackContract — contracts with their own partial composer', () => {
  const contract = createSectionStackContract({
    ...BUILTIN_SURFACE_CONTRACTS,
    ItemBoard: ITEM_BOARD,
  });
  const writingNodes = (section: Record<string, unknown>) =>
    contract
      .composePartial?.({
        sections: [{ component: 'TextBlock', props: { body: 'lead' } }, section],
      })
      .nodes.slice(2);

  it('TextBlock keeps its own growing prose', () => {
    assert.deepStrictEqual(
      writingNodes({ component: 'TextBlock', props: { highlight: 'Hours', body: 'We open at 9' } }),
      [{ highlight: 'Hours', body: 'We open at 9', id: 'TextBlock-1', component: 'TextBlock' }],
    );
  });

  it('Chart keeps its own settled-point rule, including a half-written chartType', () => {
    assert.deepStrictEqual(
      writingNodes({
        component: 'Chart',
        props: {
          highlight: 'Sales',
          chartType: 'bar',
          categories: ['Q1', 'Q2', 'Q3'],
          series: [{ label: 'A', values: [1, 2, 3] }],
        },
      }),
      [
        {
          id: 'Chart-0',
          component: 'Chart',
          highlight: 'Sales',
          chartType: 'bar',
          categories: ['Q1', 'Q2'],
          series: [{ label: 'A', values: [1, 2] }],
        },
      ],
    );
    assert.deepStrictEqual(
      writingNodes({ component: 'Chart', props: { highlight: 'Sales', chartType: 'ba' } }),
      [{ id: 'Chart-0', component: 'Chart', highlight: 'Sales' }],
    );
  });

  it('an authored contract streams its settled items as its own composed tree under the section id', () => {
    const props = { title: 'Coffee', items: [{ title: 'Latte', value: '€4' }, { title: 'Moc' }] };
    assert.deepStrictEqual(writingNodes({ component: 'ItemBoard', props }), [
      { id: 'ItemBoard-0', component: 'ItemBoard', children: ['ItemBoard-0/root'] },
      {
        id: 'ItemBoard-0/root',
        component: 'Column',
        children: ['ItemBoard-0/header', 'ItemBoard-0/item-0'],
      },
      { id: 'ItemBoard-0/header', component: 'ItemBoardHeader', title: 'Coffee' },
      { id: 'ItemBoard-0/item-0', component: 'ItemBoardItem', title: 'Latte', value: '€4' },
    ]);
  });
});

describe('createSectionStackContract — authored composition', () => {
  const contract = createSectionStackContract({
    ...BUILTIN_SURFACE_CONTRACTS,
    ItemBoard: ITEM_BOARD,
  });
  const board = {
    title: 'Coffee',
    items: [
      { title: 'Latte', value: '€4' },
      { title: 'Mocha', value: '€5' },
    ],
  };

  it("expands a section through its contract's compose, ids scoped to the section", () => {
    const nodes =
      contract.compose?.({
        sections: [
          { component: 'TextBlock', props: { message: 'Our menu' } },
          { component: 'ItemBoard', props: board },
        ],
      }) ?? [];
    assert.deepStrictEqual(nodes, [
      { id: 'root', component: 'Column', children: ['TextBlock-0', 'ItemBoard-0'] },
      { id: 'TextBlock-0', component: 'TextBlock', message: 'Our menu' },
      { ...board, id: 'ItemBoard-0', component: 'ItemBoard', children: ['ItemBoard-0/root'] },
      {
        id: 'ItemBoard-0/root',
        component: 'Column',
        children: ['ItemBoard-0/header', 'ItemBoard-0/item-0', 'ItemBoard-0/item-1'],
      },
      { id: 'ItemBoard-0/header', component: 'ItemBoardHeader', title: 'Coffee' },
      { id: 'ItemBoard-0/item-0', component: 'ItemBoardItem', title: 'Latte', value: '€4' },
      { id: 'ItemBoard-0/item-1', component: 'ItemBoardItem', title: 'Mocha', value: '€5' },
    ]);
  });

  it('keeps two composed sections of the same kind apart', () => {
    const nodes =
      contract.compose?.({
        sections: [
          { component: 'ItemBoard', props: board },
          { component: 'ItemBoard', props: board },
        ],
      }) ?? [];
    const ids = nodes.map((node) => node.id);
    assert.strictEqual(new Set(ids).size, ids.length);
    assert.ok(ids.includes('ItemBoard-1/item-1'));
  });

  it('a stack reader still sees the section component and its props, and the tree resolves', () => {
    const built = buildSurfaceEvents({
      surfaceId: 'menu',
      contract,
      catalogId: 'agentplace:builtin-v1',
      props: { sections: [{ component: 'ItemBoard', props: board }] },
    });
    assert.strictEqual(built.ok, true);
    if (!built.ok) {
      return;
    }
    const surfaces = new Map<string, ReducedSurface>();
    for (const event of built.events) {
      reduceSurfaceEvent(surfaces, event.name, event.value);
    }
    const surface = surfaces.get('menu');
    assert.deepStrictEqual(sectionsOnScreen(surface), [{ component: 'ItemBoard', props: board }]);
    const tree = surface ? resolveSurface(surface, {}) : null;
    const section = tree?.children[0];
    assert.strictEqual(section?.component, 'ItemBoard');
    assert.deepStrictEqual(
      section?.children[0]?.children.map((child) => child.component),
      ['ItemBoardHeader', 'ItemBoardItem', 'ItemBoardItem'],
    );
    assert.deepStrictEqual(tree?.danglingChildIds, []);
  });

  it('a composed root of the section component takes the section id, rendering it once', () => {
    const framed: ComponentContract = {
      component: 'Framed',
      purpose: 'Fixture.',
      props: {
        title: { type: 'string', description: 'Title' },
        note: { type: 'string', description: 'Note' },
      },
      compose: (props) => [
        { id: 'root', component: 'Framed', title: props.title, children: ['body'] },
        { id: 'body', component: 'Text', text: props.note },
      ],
    };
    const nodes =
      createSectionStackContract({ Framed: framed }).compose?.({
        sections: [{ component: 'Framed', props: { title: 'Hours', note: 'Open at 9' } }],
      }) ?? [];
    assert.deepStrictEqual(nodes, [
      { id: 'root', component: 'Column', children: ['Framed-0'] },
      {
        id: 'Framed-0',
        component: 'Framed',
        title: 'Hours',
        note: 'Open at 9',
        children: ['Framed-0/body'],
      },
      { id: 'Framed-0/body', component: 'Text', text: 'Open at 9' },
    ]);
  });

  it('rewrites single-child references under the section id', () => {
    const wrapped: ComponentContract = {
      component: 'Wrapped',
      purpose: 'Fixture.',
      props: { label: { type: 'string', description: 'Label' } },
      compose: (props) => [
        { id: 'root', component: 'Card', child: 'inner' },
        { id: 'inner', component: 'Text', text: props.label },
      ],
    };
    const nodes =
      createSectionStackContract({ Wrapped: wrapped }).compose?.({
        sections: [{ component: 'Wrapped', props: { label: 'Hi' } }],
      }) ?? [];
    assert.deepStrictEqual(nodes.slice(1), [
      { label: 'Hi', id: 'Wrapped-0', component: 'Wrapped', children: ['Wrapped-0/root'] },
      { id: 'Wrapped-0/root', component: 'Card', child: 'Wrapped-0/inner' },
      { id: 'Wrapped-0/inner', component: 'Text', text: 'Hi' },
    ]);
  });

  it('a streamed authored section carries no half-written value anywhere', () => {
    const nodes =
      contract.composePartial?.({
        sections: [
          {
            component: 'ItemBoard',
            props: {
              title: 'Coffee',
              items: [
                { title: 'Latte', value: '€4.50' },
                { title: 'Mocha', value: '€4.' },
              ],
            },
          },
        ],
      }).nodes ?? [];
    const wire = JSON.stringify(nodes);
    assert.ok(wire.includes('Latte'));
    assert.ok(!wire.includes('Mocha'), 'the item being written stays off the wire');
    assert.ok(!wire.includes('"€4."'), 'a half-written price stays off the wire');
  });

  it('degrades to a leaf node when an authored compose throws on a still-streaming section', () => {
    const throwing: ComponentContract = {
      component: 'Fragile',
      purpose: 'Fixture.',
      props: { title: { type: 'string', description: 'Title' } },
      compose: () => {
        throw new Error('unexpected props');
      },
    };
    const fragile = createSectionStackContract({ Fragile: throwing });
    const nodes =
      fragile.composePartial?.({
        sections: [
          { component: 'Fragile', props: { title: 'A' } },
          { component: 'Fragile', props: {} },
        ],
      }).nodes ?? [];
    assert.deepStrictEqual(nodes.slice(1, 2), [
      { id: 'Fragile-0', component: 'Fragile', title: 'A' },
    ]);
  });
});

describe('sectionNodeId — identity, not position', () => {
  const form = (fieldIds: string[]) => ({
    component: 'Form',
    props: { fields: fieldIds.map((id) => ({ id, label: id, kind: 'text' })) },
  });

  it('is stable when only content changes', () => {
    const before = sectionNodeId(form(['name', 'date']), 0, ['Form']);
    const relabelled = {
      component: 'Form',
      props: {
        fields: [
          { id: 'name', label: 'Your full name', kind: 'text' },
          { id: 'date', label: 'Preferred date', kind: 'text' },
        ],
      },
    };
    assert.strictEqual(sectionNodeId(relabelled, 0, ['Form']), before);
  });

  it('is stable when the section moves position', () => {
    const at0 = sectionNodeId(form(['name']), 0, ['Form']);
    const at3 = sectionNodeId(form(['name']), 3, ['TextBlock', 'TextBlock', 'TextBlock', 'Form']);
    assert.strictEqual(at3, at0);
  });

  it('DIFFERS for a different form — no cross-form DOM reuse', () => {
    assert.notStrictEqual(
      sectionNodeId(form(['name', 'date']), 0, ['Form']),
      sectionNodeId(form(['email', 'message']), 0, ['Form']),
    );
  });

  it('falls back to a type-scoped ordinal with no identity key', () => {
    const text = (markdown: string) => ({ component: 'TextBlock', props: { markdown } });
    assert.strictEqual(sectionNodeId(text('hello'), 0, ['TextBlock']), 'TextBlock-0');
    assert.strictEqual(sectionNodeId(text('second'), 1, ['TextBlock', 'TextBlock']), 'TextBlock-1');
  });

  it('scopes the ordinal by component, so an inserted TextBlock does not renumber a Table', () => {
    const table = { component: 'Table', props: { rows: [] } };
    const before = sectionNodeId(table, 0, ['Table']);
    const after = sectionNodeId(table, 1, ['TextBlock', 'Table']);
    assert.strictEqual(after, before, 'the Table is still the first Table');
  });
});
