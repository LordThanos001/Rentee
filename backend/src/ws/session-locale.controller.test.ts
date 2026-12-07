import assert from 'node:assert';
import { describe, it } from 'node:test';
import type {
  IStateNode,
  SessionPresentationLocale,
  StateChangeEvent,
} from '../bl/agent/agent-library.ts';
import { SessionLocaleController } from './session-locale.controller.ts';

class LocaleNode implements IStateNode<SessionPresentationLocale> {
  readonly path = '/sessions/session-1/presentationLocale';
  readonly name = 'presentationLocale';
  data: SessionPresentationLocale | null;
  loaded = false;
  loading = false;
  readonly children = new Map<string, IStateNode>();
  readonly writes: SessionPresentationLocale[] = [];
  #subscriber: ((event: StateChangeEvent) => void) | null = null;

  constructor(initial: SessionPresentationLocale | null) {
    this.data = initial;
  }

  async load(): Promise<void> {
    this.loaded = true;
  }

  async set(value: SessionPresentationLocale): Promise<void> {
    await Promise.resolve();
    this.data = structuredClone(value);
    this.loaded = true;
    this.writes.push(structuredClone(value));
  }

  async delete(): Promise<void> {
    this.data = null;
  }

  async append(): Promise<number> {
    return 0;
  }

  at(): IStateNode {
    throw new Error('not implemented');
  }

  subscribe(handler: (event: StateChangeEvent) => void): () => void;
  subscribe(_pattern: string, handler: (event: StateChangeEvent) => void): () => void;
  subscribe(
    patternOrHandler: string | ((event: StateChangeEvent) => void),
    maybeHandler?: (event: StateChangeEvent) => void,
  ): () => void {
    this.#subscriber =
      typeof patternOrHandler === 'function' ? patternOrHandler : (maybeHandler ?? null);
    return () => {
      this.#subscriber = null;
    };
  }

  emit(value: SessionPresentationLocale): void {
    this.#subscriber?.({
      path: this.path,
      change: 'set',
      value,
      source: 'remote',
      timestamp: new Date().toISOString(),
    });
  }
}

function controller() {
  return new SessionLocaleController({ sourceLocale: 'en' });
}

describe('SessionLocaleController', () => {
  it('restores preference only before the conversation establishes its language', async () => {
    for (const source of ['default', 'navigator', 'conversation', 'explicit'] as const) {
      const locale = controller();
      const initial = { messageLocale: 'en', formatLocale: 'en', source, revision: 3 };
      const node = new LocaleNode(initial);
      await locale.bind(node);
      const restored = await locale.restore({ locale: 'zh-hant-tw', source: 'explicit' });
      const established = source === 'explicit' || source === 'conversation';
      assert.equal(restored.formatLocale, established ? 'en' : 'zh-Hant-TW');
      assert.equal(node.writes.length, established ? 0 : 1);
      const duplicate = await locale.restore({ locale: 'fr', source: 'explicit' });
      assert.deepStrictEqual(duplicate, restored);
    }
  });

  it('checks passive authority inside the queue after an earlier manual switch commits', async () => {
    const locale = controller();
    const node = new LocaleNode(null);
    await locale.bind(node);
    const gate = Promise.withResolvers<void>();
    const originalSet = node.set.bind(node);
    node.set = async (value) => {
      await gate.promise;
      await originalSet(value);
    };
    const manual = locale.propose('de', 'explicit');
    const passive = locale.restore({ locale: 'fr', source: 'explicit' });
    gate.resolve();
    assert.deepStrictEqual(await passive, await manual);
    assert.equal(locale.current.messageLocale, 'de');
  });

  it('lets a new manual choice supersede a pending restore without racing its write', async () => {
    const locale = controller();
    const node = new LocaleNode(null);
    await locale.bind(node);
    const gate = Promise.withResolvers<void>();
    const originalSet = node.set.bind(node);
    node.set = async (value) => {
      await gate.promise;
      await originalSet(value);
    };
    const passive = locale.restore({ locale: 'fr', source: 'explicit' });
    const manual = locale.propose('de', 'explicit');
    assert.equal(locale.current.messageLocale, 'en');
    gate.resolve();
    await passive;
    await manual;
    assert.deepStrictEqual(
      node.writes.map((value) => value.messageLocale),
      ['en', 'fr', 'de'],
    );
  });

  it('does not restore navigator over conversation authority', async () => {
    const locale = controller();
    await locale.propose('de', 'conversation');
    await locale.restore({ locale: 'fr', source: 'navigator' });
    assert.equal(locale.current.messageLocale, 'de');
  });
  it('publishes local and newer durable commits once and stops on unsubscribe', async () => {
    const locale = controller();
    const node = new LocaleNode(null);
    await locale.bind(node);
    const observed: SessionPresentationLocale[] = [];
    const unsubscribe = locale.subscribe((value) => observed.push(value));
    const ru = await locale.propose('ru', 'explicit');
    node.emit(ru);
    node.emit({ ...ru, revision: 0 });
    const de = await locale.propose('de', 'conversation');
    node.emit(de);
    assert.deepStrictEqual(observed, [ru, de]);
    const fr = { ...ru, messageLocale: 'fr', formatLocale: 'fr', revision: 3 };
    node.emit(fr);
    assert.deepStrictEqual(observed, [ru, de, fr]);
    unsubscribe();
    await locale.propose('de', 'explicit');
    assert.deepStrictEqual(observed, [ru, de, fr]);
  });

  it('does not publish a failed write or roll back a commit when an observer throws', async () => {
    const locale = controller();
    const node = new LocaleNode(null);
    await locale.bind(node);
    const observed: string[] = [];
    locale.subscribe(() => {
      throw new Error('observer unavailable');
    });
    locale.subscribe((value) => observed.push(value.messageLocale));
    await locale.propose('ru', 'explicit');
    assert.deepStrictEqual(observed, ['ru']);
    node.set = async () => {
      throw new Error('storage unavailable');
    };
    await assert.rejects(locale.propose('fr', 'explicit'), /storage unavailable/);
    assert.strictEqual(locale.current.messageLocale, 'ru');
    assert.deepStrictEqual(observed, ['ru']);
    locale.dispose();
  });

  it('does not regress after a newer remote revision arrives during persistence', async () => {
    const locale = controller();
    const node = new LocaleNode(null);
    await locale.bind(node);
    node.set = async () => {
      node.emit({ messageLocale: 'fr', formatLocale: 'fr', source: 'explicit', revision: 8 });
    };
    const current = await locale.propose('ru', 'explicit');
    assert.strictEqual(current.messageLocale, 'fr');
    assert.strictEqual(current.revision, 8);
  });
  it('initializes and persists the canonical source default as one whole record', async () => {
    const locale = controller();
    const node = new LocaleNode(null);
    const current = await locale.bind(node);
    assert.deepStrictEqual(current, {
      messageLocale: 'en',
      formatLocale: 'en',
      source: 'default',
      revision: 0,
    });
    assert.deepStrictEqual(node.writes, [current]);
  });

  it('rehydrates durable desired locale before the next proposal', async () => {
    const stored: SessionPresentationLocale = {
      messageLocale: 'fr',
      formatLocale: 'fr-CA',
      source: 'explicit',
      revision: 7,
    };
    const locale = controller();
    const node = new LocaleNode(stored);
    assert.deepStrictEqual(await locale.bind(node), stored);
    const changed = await locale.propose('de-DE', 'explicit');
    assert.deepStrictEqual(changed, {
      messageLocale: 'de-DE',
      formatLocale: 'de-DE',
      source: 'explicit',
      revision: 8,
    });
  });

  it('uses navigator only to initialize a default session', async () => {
    const locale = controller();
    await locale.bind(new LocaleNode(null));
    assert.deepStrictEqual(await locale.propose('fr-fr', 'navigator'), {
      messageLocale: 'fr-FR',
      formatLocale: 'fr-FR',
      source: 'navigator',
      revision: 1,
    });
    assert.strictEqual((await locale.propose('de', 'navigator')).messageLocale, 'fr-FR');
  });

  it('commits clear conversational evidence immediately over navigator and prior conversation', async () => {
    const locale = controller();
    await locale.bind(new LocaleNode(null));
    await locale.propose('en', 'navigator');

    const firstConversation = await locale.propose('pl', 'conversation');
    assert.deepStrictEqual(firstConversation, {
      messageLocale: 'pl',
      formatLocale: 'pl',
      source: 'conversation',
      revision: 2,
    });

    const nextConversation = await locale.propose('uk', 'conversation');
    assert.deepStrictEqual(nextConversation, {
      messageLocale: 'uk',
      formatLocale: 'uk',
      source: 'conversation',
      revision: 3,
    });
  });

  it('records conversation authority when it confirms the navigator locale', async () => {
    const locale = controller();
    await locale.bind(new LocaleNode(null));
    await locale.propose('fr', 'navigator');

    const committed = await locale.propose('fr', 'conversation');
    assert.deepStrictEqual(committed, {
      messageLocale: 'fr',
      formatLocale: 'fr',
      source: 'conversation',
      revision: 2,
    });
  });

  it('does not downgrade explicit authority when conversation confirms the same locale', async () => {
    const locale = controller();
    await locale.bind(new LocaleNode(null));
    const explicit = await locale.propose('fr', 'explicit');

    assert.deepStrictEqual(await locale.propose('fr', 'conversation'), explicit);
  });

  it('switches from a manual choice on clear conversational evidence, not navigator hints', async () => {
    const locale = controller();
    await locale.bind(new LocaleNode(null));
    await locale.propose('en', 'explicit');

    const switched = await locale.propose('pl', 'conversation');
    assert.deepStrictEqual(switched, {
      messageLocale: 'pl',
      formatLocale: 'pl',
      source: 'conversation',
      revision: 2,
    });
    assert.deepStrictEqual(await locale.propose('de', 'navigator'), switched);
  });

  it('retains a conversational switch after rehydration but restores preference in a new session', async () => {
    const savedPreference = { locale: 'en', source: 'explicit' } as const;
    const node = new LocaleNode(null);
    const original = controller();
    await original.bind(node);
    await original.restore(savedPreference);
    const switched = await original.propose('fr', 'conversation');
    original.dispose();

    const resumed = controller();
    await resumed.bind(node);
    assert.deepStrictEqual(await resumed.restore(savedPreference), switched);

    const fresh = controller();
    await fresh.bind(new LocaleNode(null));
    assert.equal((await fresh.restore(savedPreference)).messageLocale, 'en');
  });

  it('does not let queued passive restoration undo a conversational switch', async () => {
    const locale = controller();
    const node = new LocaleNode(null);
    await locale.bind(node);
    await locale.propose('en', 'explicit');
    const gate = Promise.withResolvers<void>();
    const originalSet = node.set.bind(node);
    node.set = async (value) => {
      await gate.promise;
      await originalSet(value);
    };
    const conversation = locale.propose('fr', 'conversation');
    const reconnect = locale.restore({ locale: 'en', source: 'explicit' });
    gate.resolve();
    assert.deepStrictEqual(await reconnect, await conversation);
    assert.equal(locale.current.messageLocale, 'fr');
  });

  it('allows a later explicit request to replace the prior visitor preference', async () => {
    const locale = controller();
    await locale.bind(new LocaleNode(null));
    await locale.propose('en', 'explicit');

    assert.deepStrictEqual(await locale.propose('fr-CA', 'explicit'), {
      messageLocale: 'fr-CA',
      formatLocale: 'fr-CA',
      source: 'explicit',
      revision: 2,
    });
  });

  it('serializes concurrent proposals and keeps revisions monotonic', async () => {
    const locale = controller();
    const node = new LocaleNode(null);
    await locale.bind(node);
    const results = await Promise.all([
      locale.propose('fr', 'explicit'),
      locale.propose('de', 'explicit'),
      locale.propose('pl', 'explicit'),
    ]);
    assert.deepStrictEqual(
      results.map((result) => result.revision),
      [1, 2, 3],
    );
    assert.deepStrictEqual(
      node.writes.map((write) => write.revision),
      [0, 1, 2, 3],
    );
  });

  it('keeps full formatting locale while selecting a compatible message locale', async () => {
    const locale = new SessionLocaleController({
      sourceLocale: 'en',
      selectMessageLocale: (formatLocale) => (formatLocale === 'fr-CA' ? 'fr' : formatLocale),
    });
    await locale.bind(new LocaleNode(null));
    assert.deepStrictEqual(await locale.propose('fr-CA', 'explicit'), {
      messageLocale: 'fr',
      formatLocale: 'fr-CA',
      source: 'explicit',
      revision: 1,
    });
  });

  it('rejects invalid tags and ignores conflicting non-newer remote records', async () => {
    const locale = controller();
    const node = new LocaleNode(null);
    await locale.bind(node);
    await assert.rejects(() => locale.propose('not_a_locale', 'explicit'));
    await locale.propose('fr', 'explicit');
    node.emit({
      messageLocale: 'de',
      formatLocale: 'de',
      source: 'explicit',
      revision: 1,
    });
    assert.strictEqual(locale.current.messageLocale, 'fr');
  });
});
