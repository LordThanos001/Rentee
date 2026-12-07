import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'best-effort-json-parser';
import type { ComponentContract } from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import { composeGenericPartial, propStreamPolicy } from './generic-partial.ts';
import { FILE_DOWNLOAD } from './file-download.ts';
import { FORM } from './form.ts';
import { IMAGE } from './image.ts';
import { STEPS } from './steps.ts';
import { TABLE } from './table.ts';
import { VIDEO } from './video.ts';

const COLUMNS = [
  { header: 'Service', accessor: 's' },
  { header: 'Price', accessor: 'p' },
];

describe('propStreamPolicy', () => {
  it('grows prose and settles identities, enums, URLs and non-strings', () => {
    assert.equal(propStreamPolicy('highlight', { type: 'string', description: 'Point' }), 'grow');
    assert.equal(propStreamPolicy('src', { type: 'string', description: 'Image' }), 'settled');
    assert.equal(propStreamPolicy('imageUrl', { type: 'string', description: 'Image' }), 'settled');
    assert.equal(propStreamPolicy('selectedId', { type: 'string', description: 'Id' }), 'settled');
    assert.equal(propStreamPolicy('poster', { type: 'string', description: 'Poster' }), 'settled');
    assert.equal(
      propStreamPolicy('target', { type: 'string', description: 'URL of the page' }),
      'settled',
    );
    assert.equal(
      propStreamPolicy('kind', { type: 'string', enum: ['a', 'b'], description: 'Kind' }),
      'settled',
    );
    assert.equal(propStreamPolicy('count', { type: 'number', description: 'Count' }), 'settled');
    assert.equal(propStreamPolicy('live', { type: 'boolean', description: 'Live' }), 'settled');
    assert.equal(propStreamPolicy('meta', { type: 'object', description: 'Meta' }), 'settled');
  });

  it('honours an explicit stream policy', () => {
    assert.equal(
      propStreamPolicy('src', { type: 'string', stream: 'grow', description: 'Image' }),
      'grow',
    );
    assert.equal(
      propStreamPolicy('note', { type: 'string', stream: 'settled', description: 'Note' }),
      'settled',
    );
  });
});

describe('composeGenericPartial', () => {
  it('streams settled table rows and withholds the row being written', () => {
    const node = composeGenericPartial(TABLE, {
      highlight: 'Prices',
      columns: COLUMNS,
      rows: [
        ['Tune-up', '$80'],
        ['Wash', '$1'],
      ],
    });
    assert.deepEqual(node, {
      id: 'root',
      component: 'Table',
      highlight: 'Prices',
      columns: COLUMNS,
      rows: [['Tune-up', '$80']],
    });
  });

  it('shows table columns before any row has settled', () => {
    const node = composeGenericPartial(TABLE, { columns: COLUMNS, rows: [['Tune']] });
    assert.deepEqual(node, { id: 'root', component: 'Table', columns: COLUMNS });
  });

  it('streams settled steps and a growing last step title once its state settled', () => {
    const node = composeGenericPartial(STEPS, {
      highlight: 'How a booking works',
      steps: [
        { state: 'done', label: 'Book' },
        { state: 'active', label: 'Vis' },
      ],
    });
    assert.deepEqual(node, {
      id: 'root',
      component: 'Steps',
      highlight: 'How a booking works',
      steps: [
        { label: 'Book', state: 'done' },
        { label: 'Vis', state: 'active' },
      ],
    });
  });

  it('withholds a growing step whose required state has not been written', () => {
    const node = composeGenericPartial(STEPS, {
      steps: [{ state: 'done', label: 'Book' }, { label: 'Visit' }],
    });
    assert.deepEqual(node?.steps, [{ label: 'Book', state: 'done' }]);
  });

  it('never shows a half-written enum', () => {
    const growing = composeGenericPartial(FORM, {
      fields: [
        { id: 'name', label: 'Name', kind: 'text' },
        { id: 'email', label: 'Email', kind: 'ema' },
      ],
    });
    assert.deepEqual(growing?.fields, [{ id: 'name', label: 'Name', kind: 'text' }]);

    const settledInvalid = composeGenericPartial(FORM, {
      fields: [
        { id: 'email', label: 'Email', kind: 'ema' },
        { id: 'name', label: 'Name', kind: 'text' },
      ],
    });
    assert.equal(settledInvalid, null);

    const topLevel = composeGenericPartial(FORM, {
      fields: [{ id: 'name', label: 'Name', kind: 'text' }],
      columns: '1',
    });
    assert.equal(topLevel?.columns, undefined);
  });

  it('never shows a half-written image src', () => {
    assert.equal(composeGenericPartial(IMAGE, { alt: 'A cat', src: 'https://exa' }), null);
    assert.deepEqual(
      composeGenericPartial(IMAGE, { src: 'https://example.com/cat.png', alt: 'A c' }),
      { id: 'root', component: 'Image', src: 'https://example.com/cat.png', alt: 'A c' },
    );
  });

  it('withholds undeclared props from the preview', () => {
    const contract: ComponentContract = {
      component: 'Note',
      purpose: 'Note.',
      props: {
        title: { type: 'string', required: true, description: 'Title' },
        body: { type: 'string', description: 'Body' },
      },
    };
    const node = composeGenericPartial(contract, {
      title: 'How tides work',
      body: 'The moon pulls',
      extra: '<p>x</p>',
    });
    assert.deepEqual(node, {
      id: 'root',
      component: 'Note',
      title: 'How tides work',
      body: 'The moon pulls',
    });
  });

  it('yields null while no required prop has started', () => {
    assert.equal(composeGenericPartial(VIDEO, { highlight: 'A tour' }), null);
    assert.equal(composeGenericPartial(TABLE, { highlight: 'Prices', columns: [] }), null);
    assert.equal(composeGenericPartial(STEPS, { steps: [{ label: 'Bo' }] }), null);
  });

  it('streams any started prop of a contract that requires none', () => {
    const contract: ComponentContract = {
      component: 'Note',
      purpose: 'Note.',
      props: {
        title: { type: 'string', description: 'Title' },
        count: { type: 'number', description: 'Count' },
      },
    };
    assert.equal(composeGenericPartial(contract, {}), null);
    assert.equal(composeGenericPartial(contract, { count: 12 }), null);
    assert.deepEqual(composeGenericPartial(contract, { count: 125, title: 'Hel' }), {
      id: 'root',
      component: 'Note',
      count: 125,
      title: 'Hel',
    });
  });

  it('emits a FileDownload only once its path has settled', () => {
    assert.equal(composeGenericPartial(FILE_DOWNLOAD, { filename: 'sol' }), null);
    assert.equal(
      composeGenericPartial(FILE_DOWNLOAD, { filename: 'solar.pptx', path: 'agent-storage:pri' }),
      null,
    );
    assert.deepEqual(
      composeGenericPartial(FILE_DOWNLOAD, {
        path: 'agent-storage:private/solar.pptx',
        filename: 'sol',
      }),
      {
        id: 'root',
        component: 'FileDownload',
        filename: 'sol',
        path: 'agent-storage:private/solar.pptx',
      },
    );
  });

  for (const [contract, props] of [
    [FILE_DOWNLOAD, { filename: 'solar.pptx', path: 'agent-storage:private/solar.pptx' }],
    [FILE_DOWNLOAD, { path: 'agent-storage:private/solar.pptx', filename: 'solar.pptx' }],
    [IMAGE, { src: 'https://example.com/cat.png', alt: 'A cat on a mat' }],
    [IMAGE, { alt: 'A cat on a mat', src: 'https://example.com/cat.png' }],
  ] as const) {
    it(`never withdraws a shown ${contract.component} node while ${Object.keys(props).join(' then ')} stream`, () => {
      const json = JSON.stringify(props);
      let shown = false;
      for (let cut = 1; cut <= json.length; cut++) {
        const partial = parse(json.slice(0, cut));
        const node = composeGenericPartial(contract, partial);
        assert.ok(!(shown && node === null), `withdrawn at ${json.slice(0, cut)}`);
        shown ||= node !== null;
      }
    });
  }

  it('waits for a choice option value to settle', () => {
    const writing = (option: Record<string, unknown>) =>
      composeGenericPartial(FORM, {
        fields: [{ id: 'colour', label: 'Colour', kind: 'choice', options: [option] }],
      })?.fields;
    const fieldOnly = [{ id: 'colour', label: 'Colour', kind: 'choice' }];
    assert.deepEqual(writing({ value: 're' }), fieldOnly);
    assert.deepEqual(writing({ label: 'Red', value: 're' }), fieldOnly);
    assert.deepEqual(writing({ value: 'red', label: 'Re' }), [
      { ...fieldOnly[0], options: [{ value: 'red', label: 'Re' }] },
    ]);
  });
});
