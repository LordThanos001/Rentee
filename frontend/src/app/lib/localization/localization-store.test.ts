import assert from 'node:assert';
import { describe, it } from 'node:test';
import type { LocalizationClientBuild } from '../../../../../shared/localization.ts';
import { LocalizationStore, directionForLocale } from './localization-store.ts';

const REVISION = 'a'.repeat(64);
const BUILD: LocalizationClientBuild = {
  catalogRevision: REVISION,
  sourceLocale: 'en',
  bundles: [{ locale: 'en', messages: { count: '{count} bookings', home: 'Home' } }],
};

describe('LocalizationStore', () => {
  it('starts with the embedded source bundle and no claimed activation', () => {
    const store = new LocalizationStore(BUILD);
    assert.deepStrictEqual(store.getSnapshot(), {
      catalogRevision: REVISION,
      messageLocale: 'en',
      formatLocale: 'en',
      messages: { count: '{count} bookings', home: 'Home' },
      direction: 'ltr',
      activeIdentity: null,
      activationVersion: 0,
      transition: { status: 'idle' },
    });
  });

  it('keeps current wording while the admitted locale awaits its bundle', () => {
    const store = new LocalizationStore(BUILD);
    store.beginSession();
    assert.equal(store.receiveCommitted(committed('ja-JP', 'ja-JP', 1, 'navigator')), true);
    assert.equal(store.getSnapshot().messageLocale, 'en');
    assert.equal(store.getSnapshot().transition.status, 'pending');
    assert.equal(
      store.receiveBundleReady(ready('ja-JP', 1, { count: '{count}件の予約', home: 'ホーム' })),
      true,
    );
    assert.equal(store.getSnapshot().messageLocale, 'ja-JP');
  });

  it('accepts a new session revision without erasing usable labels', () => {
    const store = new LocalizationStore(BUILD);
    store.receiveCommitted(committed('pl', 'pl', 9, 'explicit'));
    store.receiveBundleReady(ready('pl', 9, { count: '{count} rezerwacji', home: 'Główna' }));
    store.beginSession();
    assert.equal(store.getSnapshot().messageLocale, 'pl');
    assert.equal(store.getSnapshot().activeIdentity, null);
    assert.equal(store.receiveCommitted(committed('fr', 'fr', 1, 'explicit')), true);
    assert.equal(store.desiredLocale?.formatLocale, 'fr');
  });

  it('does not install or acknowledge an identical bundle twice', async () => {
    const store = new LocalizationStore(BUILD);
    const acknowledgements: number[] = [];
    store.setActivationSender(async (identity) => {
      acknowledgements.push(identity.sessionLocaleRevision);
      return { accepted: true };
    });
    store.receiveCommitted(committed('en', 'en', 1));
    store.receiveBundleReady(ready('en', 1, BUILD.bundles[0].messages));
    const snapshot = store.getSnapshot();
    await store.acknowledgeInstalledActivation(snapshot.activationVersion, snapshot.activeIdentity);
    store.receiveBundleReady(ready('en', 1, BUILD.bundles[0].messages));
    assert.equal(store.getSnapshot().activationVersion, snapshot.activationVersion);
    await store.acknowledgeInstalledActivation(snapshot.activationVersion, snapshot.activeIdentity);
    assert.deepStrictEqual(acknowledgements, [1]);
  });

  it('keeps prior UI on commit and atomically exposes only a complete current bundle', () => {
    const store = new LocalizationStore(BUILD);
    assert.strictEqual(store.receiveCommitted(committed('ar-EG', 'ar', 3)), true);
    assert.strictEqual(store.getSnapshot().messageLocale, 'en');
    assert.deepStrictEqual(store.getSnapshot().transition, {
      status: 'pending',
      messageLocale: 'ar',
      formatLocale: 'ar-EG',
    });
    assert.strictEqual(
      store.receiveBundleReady(ready('ar', 3, { count: '{count} حجوزات', home: 'الرئيسية' })),
      true,
    );
    assert.deepStrictEqual(store.getSnapshot(), {
      catalogRevision: REVISION,
      messageLocale: 'ar',
      formatLocale: 'ar-EG',
      messages: { count: '{count} حجوزات', home: 'الرئيسية' },
      direction: 'rtl',
      activeIdentity: {
        catalogRevision: REVISION,
        messageLocale: 'ar',
        sessionLocaleRevision: 3,
      },
      activationVersion: 1,
      transition: { status: 'idle' },
    });
  });

  it('rejects stale, wrong-build, mismatched, incomplete, and noncanonical bundles', () => {
    const store = new LocalizationStore(BUILD);
    store.receiveCommitted(committed('fr-CA', 'fr', 4));
    assert.strictEqual(store.receiveCommitted(committed('de', 'de', 4)), false);
    assert.strictEqual(
      store.receiveBundleReady(ready('fr', 3, { count: '{count} réservations', home: 'Accueil' })),
      false,
    );
    assert.strictEqual(
      store.receiveBundleReady({
        ...ready('fr', 4, { count: '{count} réservations', home: 'Accueil' }),
        catalogRevision: 'b'.repeat(64),
      }),
      false,
    );
    assert.strictEqual(store.receiveBundleReady(ready('de', 4, { count: 'x', home: 'y' })), false);
    assert.strictEqual(store.receiveBundleReady(ready('fr', 4, { home: 'Accueil' })), false);
    assert.strictEqual(
      store.receiveBundleReady(ready('fr-ca', 4, { count: 'x', home: 'y' })),
      false,
    );
    assert.strictEqual(store.getSnapshot().messageLocale, 'en');
  });

  it('retries the committed locale and restores the failed state when transport rejects', async () => {
    const store = new LocalizationStore(BUILD);
    const requests: Array<{ locale: string; activeBundle: unknown }> = [];
    store.setResolutionRequester(async (locale, activeBundle) => {
      requests.push({ locale, activeBundle });
    });
    store.receiveCommitted(committed('mr-IN', 'mr', 2));
    store.receiveSourceFallback({
      catalogRevision: REVISION,
      messageLocale: 'mr',
      sessionLocaleRevision: 2,
      reason: 'generation-failed',
    });

    await store.retryResolution();

    assert.deepStrictEqual(requests, [{ locale: 'mr-IN', activeBundle: undefined }]);
    assert.deepStrictEqual(store.getSnapshot().transition, {
      status: 'pending',
      messageLocale: 'mr',
      formatLocale: 'mr-IN',
    });

    store.receiveSourceFallback({
      catalogRevision: REVISION,
      messageLocale: 'mr',
      sessionLocaleRevision: 2,
      reason: 'storage-failed',
    });
    store.setResolutionRequester(async () => {
      throw new Error('transport unavailable');
    });
    await store.retryResolution();
    assert.deepStrictEqual(store.getSnapshot().transition, {
      status: 'failed',
      messageLocale: 'mr',
      formatLocale: 'mr-IN',
      reason: 'storage-failed',
      explicit: true,
    });
  });

  it('requests a fresh acknowledgement after reattaching to the same session', async () => {
    const store = new LocalizationStore(BUILD);
    store.receiveCommitted(committed('fr', 'fr', 1));
    const acknowledgements: unknown[] = [];
    store.setActivationSender(async (identity) => {
      acknowledgements.push(identity);
      return { accepted: true };
    });
    const bundle = ready('fr', 1, { count: '{count} réservations', home: 'Accueil' });
    store.receiveBundleReady(bundle);
    await store.acknowledgeInstalledActivation(
      store.getSnapshot().activationVersion,
      store.getSnapshot().activeIdentity,
    );
    store.beginSession();
    store.receiveCommitted(committed('fr', 'fr', 1));
    store.receiveBundleReady(bundle);
    await store.acknowledgeInstalledActivation(
      store.getSnapshot().activationVersion,
      store.getSnapshot().activeIdentity,
    );
    assert.strictEqual(acknowledgements.length, 2);
    assert.strictEqual(store.getSnapshot().activationVersion, 2);
  });

  it('does not change active UI for a matching source fallback', () => {
    const store = new LocalizationStore(BUILD);
    store.receiveCommitted(committed('de', 'de', 2));
    assert.strictEqual(
      store.receiveSourceFallback({
        catalogRevision: REVISION,
        messageLocale: 'de',
        sessionLocaleRevision: 2,
        reason: 'generation-failed',
      }),
      true,
    );
    assert.strictEqual(store.getSnapshot().messageLocale, 'en');
    assert.deepStrictEqual(store.getSnapshot().transition, {
      status: 'failed',
      messageLocale: 'de',
      formatLocale: 'de',
      reason: 'generation-failed',
      explicit: true,
    });
  });

  it('allows duplicate delivery to retry a lost activation acknowledgement', async () => {
    const store = new LocalizationStore(BUILD);
    store.receiveCommitted(committed('en', 'en', 1));
    const bundle = ready('en', 1, BUILD.bundles[0].messages);
    let calls = 0;
    store.setActivationSender(async () => ({ accepted: ++calls > 1 }));
    store.receiveBundleReady(bundle);
    await store.acknowledgeInstalledActivation(
      store.getSnapshot().activationVersion,
      store.activeIdentity() ?? null,
    );
    store.receiveBundleReady(bundle);
    await store.acknowledgeInstalledActivation(
      store.getSnapshot().activationVersion,
      store.activeIdentity() ?? null,
    );
    assert.equal(calls, 2);
  });

  it('does not apply a late acknowledgement to a new attachment', async () => {
    const store = new LocalizationStore(BUILD);
    const firstAck = Promise.withResolvers<{ accepted: boolean }>();
    let calls = 0;
    store.setActivationSender(async () => {
      calls++;
      return calls === 1 ? firstAck.promise : { accepted: true };
    });
    store.receiveCommitted(committed('en', 'en', 3));
    store.receiveBundleReady(ready('en', 3, BUILD.bundles[0].messages));
    const old = store.acknowledgeInstalledActivation(
      store.getSnapshot().activationVersion,
      store.activeIdentity() ?? null,
    );
    store.beginSession();
    store.receiveCommitted(committed('en', 'en', 1));
    store.receiveBundleReady(ready('en', 1, BUILD.bundles[0].messages));
    const current = store.acknowledgeInstalledActivation(
      store.getSnapshot().activationVersion,
      store.activeIdentity() ?? null,
    );
    firstAck.resolve({ accepted: true });
    await Promise.all([old, current]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2);
  });

  it('distinguishes automatic fallback from a failed explicit request without losing the UI', () => {
    for (const source of ['navigator', 'conversation', 'explicit'] as const) {
      const store = new LocalizationStore(BUILD);
      const visible = store.getSnapshot().messages;
      store.receiveCommitted(committed('ru', 'ru', 1, source));
      assert.strictEqual(store.getSnapshot().messages, visible);
      store.receiveSourceFallback({
        catalogRevision: REVISION,
        messageLocale: 'ru',
        sessionLocaleRevision: 1,
        reason: 'generation-failed',
      });
      const transition = store.getSnapshot().transition;
      assert.strictEqual(store.getSnapshot().messages, visible);
      assert.ok(transition.status === 'failed');
      assert.strictEqual(transition.explicit, source === 'explicit');
    }
  });

  it('derives direction from the locale script', () => {
    assert.strictEqual(directionForLocale('he-IL'), 'rtl');
    assert.strictEqual(directionForLocale('fa'), 'rtl');
    assert.strictEqual(directionForLocale('ja-JP'), 'ltr');
  });

  it('activates CJK and expanded wording without truncating bundle values', () => {
    const store = new LocalizationStore(BUILD);
    store.receiveCommitted(committed('ja-JP', 'ja', 5));
    assert.strictEqual(
      store.receiveBundleReady(
        ready('ja', 5, {
          count: '{count}件の予約',
          home: 'ホームページに戻るための非常に長いナビゲーションラベル',
        }),
      ),
      true,
    );
    assert.deepStrictEqual(store.getSnapshot().messages, {
      count: '{count}件の予約',
      home: 'ホームページに戻るための非常に長いナビゲーションラベル',
    });
    assert.strictEqual(store.getSnapshot().direction, 'ltr');
  });
});

function committed(
  formatLocale: string,
  messageLocale: string,
  revision: number,
  source: 'default' | 'navigator' | 'conversation' | 'explicit' = 'explicit',
) {
  return {
    catalogRevision: REVISION,
    locale: {
      messageLocale,
      formatLocale,
      source,
      revision,
    },
  };
}

function ready(locale: string, revision: number, messages: Record<string, string>) {
  return {
    catalogRevision: REVISION,
    messageLocale: locale,
    sessionLocaleRevision: revision,
    bundle: { locale, messages },
  };
}
