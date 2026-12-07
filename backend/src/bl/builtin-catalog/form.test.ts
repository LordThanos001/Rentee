import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FORM } from './form.ts';
import { buildSurfaceEvents, splitToolInput } from '../tools/impl/render-surface.helpers.ts';
import { isRecord } from '../../util/type-guards.ts';
import { createSectionStackContract } from './section-stack.ts';
import { projectScreen } from '../../../vendor/agentplace-voice/screen-projection.ts';

const localizedProps = {
  title: 'Ваш запрос',
  submitLabel: 'Отправить',
  fields: [
    {
      id: 'topic',
      label: 'Тема',
      kind: 'choice',
      value: 'quote',
      options: [
        { value: 'quote', label: 'Предложение' },
        { value: 'question', label: 'Вопрос' },
      ],
    },
  ],
};

describe('Form choice identity', () => {
  it('keeps stable values in render payloads and projects localized labels', () => {
    const result = buildSurfaceEvents({
      surfaceId: 'enquiry',
      catalogId: 'test',
      contract: FORM,
      props: localizedProps,
    });
    assert.ok(result.ok);
    assert.deepStrictEqual(result.events[1].value, {
      surfaceId: 'enquiry',
      components: [{ ...localizedProps, id: 'root', component: 'Form' }],
    });
    assert.match(result.fallbackMarkdown, /Тема: Предложение/);
    const voice = projectScreen({
      sections: [{ component: 'Form', props: localizedProps }],
      values: { topic: 'quote' },
      isSensitive: () => false,
      maxChars: 800,
    });
    assert.match(voice, /Предложение, Вопрос/);
    assert.match(voice, /Тема: Предложение/);
    assert.doesNotMatch(voice, /quote/);
  });

  it('rejects ambiguous or missing options both standalone and in a composition', () => {
    const stack = createSectionStackContract({ Form: FORM });
    for (const options of [
      undefined,
      [],
      ['Quote'],
      [{ value: 'quote' }],
      [{ value: '', label: 'Quote' }],
      [
        { value: 'quote', label: 'Quote' },
        { value: 'quote', label: 'Question' },
      ],
    ]) {
      const props = { ...localizedProps, fields: [{ ...localizedProps.fields[0], options }] };
      for (const [contract, payload] of [
        [FORM, props],
        [stack, { sections: [{ component: 'Form', props }] }],
      ] as const) {
        assert.strictEqual(
          buildSurfaceEvents({
            surfaceId: 'enquiry',
            catalogId: 'test',
            contract,
            props: payload,
          }).ok,
          false,
        );
      }
    }
  });

  it('accepts columns written as numbers, standalone and in a composition', () => {
    const stack = createSectionStackContract({ Form: FORM });
    for (const columns of [1, 2, '1', '2']) {
      const props = { ...localizedProps, columns };
      const standalone = buildSurfaceEvents({
        surfaceId: 'enquiry',
        catalogId: 'test',
        contract: FORM,
        props: splitToolInput(FORM, { surfaceId: 'enquiry', ...props }).props,
      });
      const composed = buildSurfaceEvents({
        surfaceId: 'enquiry',
        catalogId: 'test',
        contract: stack,
        props: { sections: [{ component: 'Form', props }] },
      });
      for (const result of [standalone, composed]) {
        assert.ok(result.ok, String(columns));
        const update = result.events[1].value;
        assert.ok(isRecord(update) && Array.isArray(update.components));
        const form = update.components.find((node) => isRecord(node) && node.component === 'Form');
        assert.ok(isRecord(form));
        assert.strictEqual(form.columns, String(columns));
      }
    }
    assert.strictEqual(
      buildSurfaceEvents({
        surfaceId: 'enquiry',
        catalogId: 'test',
        contract: stack,
        props: { sections: [{ component: 'Form', props: { ...localizedProps, columns: 3 } }] },
      }).ok,
      false,
    );
  });
});
