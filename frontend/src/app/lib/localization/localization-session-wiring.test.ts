import assert from 'node:assert';
import { describe, it } from 'node:test';
import type { LocalizationBundleIdentity } from '../../../../../shared/localization.ts';
import {
  LOCALE_BUNDLE_READY_METHOD,
  LOCALE_COMMITTED_METHOD,
  LOCALE_SOURCE_FALLBACK_METHOD,
  type LocaleCommittedParams,
  type LocaleSourceFallbackParams,
} from '../../../../../shared/ws-protocol.ts';
import {
  type LocalePreferenceStorage,
  loadExplicitLocalePreference,
  saveExplicitLocalePreference,
} from './explicit-locale-preference.ts';
import { LocalizationStore } from './localization-store.ts';
import { wireLocalizationSession } from './localization-session-wiring.ts';

const REVISION = 'a'.repeat(64);
const BUILD = {
  catalogRevision: REVISION,
  sourceLocale: 'en',
  bundles: [{ locale: 'en', messages: { home: 'Home' } }],
};

type LocalizationNotificationMethod =
  | typeof LOCALE_COMMITTED_METHOD
  | typeof LOCALE_BUNDLE_READY_METHOD
  | typeof LOCALE_SOURCE_FALLBACK_METHOD;

class MemoryStorage implements LocalePreferenceStorage {
  readonly values = new Map<string, string>();
  readonly writes: string[] = [];
  unavailable = false;

  getItem(key: string): string | null {
    if (this.unavailable) {
      throw new Error('storage unavailable');
    }
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.unavailable) {
      throw new Error('storage unavailable');
    }
    this.values.set(key, value);
    this.writes.push(value);
  }

  removeItem(key: string): void {
    if (this.unavailable) {
      throw new Error('storage unavailable');
    }
    this.values.delete(key);
  }
}

class LocalizationTransport {
  readonly hints: Array<{ locale: string; activeBundle?: LocalizationBundleIdentity }> = [];
  readonly proposals: string[] = [];
  readonly activations: LocalizationBundleIdentity[] = [];
  rejectProposal = false;
  #joined: ((localization: unknown, connectionId?: string) => void) | null = null;
  #localized: ((method: LocalizationNotificationMethod, params: unknown) => void) | null = null;

  onLocalization(handler: (method: LocalizationNotificationMethod, params: unknown) => void): void {
    this.#localized = handler;
  }

  onSessionJoined(handler: (localization: unknown, connectionId?: string) => void): void {
    this.#joined = handler;
  }

  async localeHint(locale: string, activeBundle?: LocalizationBundleIdentity): Promise<unknown> {
    this.hints.push({ locale, activeBundle });
    return undefined;
  }

  async proposeLocale(locale: string): Promise<unknown> {
    this.proposals.push(locale);
    if (this.rejectProposal) {
      throw new Error('transport unavailable');
    }
    return undefined;
  }

  async activateLocale(identity: LocalizationBundleIdentity): Promise<{ accepted: boolean }> {
    this.activations.push(identity);
    return { accepted: true };
  }

  join(localization?: LocaleCommittedParams, connectionId?: string): void {
    assert.ok(this.#joined);
    this.#joined(localization, connectionId);
  }

  committed(params: LocaleCommittedParams): void {
    assert.ok(this.#localized);
    this.#localized(LOCALE_COMMITTED_METHOD, params);
  }

  bundleReady(params: unknown): void {
    assert.ok(this.#localized);
    this.#localized(LOCALE_BUNDLE_READY_METHOD, params);
  }

  sourceFallback(params: LocaleSourceFallbackParams): void {
    assert.ok(this.#localized);
    this.#localized(LOCALE_SOURCE_FALLBACK_METHOD, params);
  }
}

describe('localization session wiring', () => {
  it('ignores a duplicate attachment snapshot after a newer manual choice', () => {
    const storage = new MemoryStorage();
    const store = new LocalizationStore(BUILD);
    const transport = new LocalizationTransport();
    wireLocalizationSession(store, transport, storage);
    transport.join(committed('fr', 3), 'connection-1');
    transport.committed(committed('de', 4));
    saveExplicitLocalePreference('en', storage);
    transport.join(committed('fr', 3), 'connection-1');
    transport.committed(committed('de', 4));
    assert.equal(store.desiredLocale?.revision, 4);
    assert.equal(loadExplicitLocalePreference(storage), 'en');
    transport.join(committed('pl', 1), 'connection-2');
    assert.equal(store.desiredLocale?.revision, 1);
    assert.equal(loadExplicitLocalePreference(storage), 'en');
  });
  it('re-reads storage before each attachment without a post-join language RPC', () => {
    const storage = new MemoryStorage();
    saveExplicitLocalePreference('pl', storage);
    const store = new LocalizationStore(BUILD);
    const transport = new LocalizationTransport();
    const candidate = wireLocalizationSession(store, transport, storage);
    assert.deepStrictEqual(candidate(), { locale: 'pl', source: 'explicit' });
    saveExplicitLocalePreference('en', storage);
    assert.deepStrictEqual(candidate(), { locale: 'en', source: 'explicit' });
    transport.join(committed('pl', 3));
    assert.deepStrictEqual(transport.proposals, []);
    assert.deepStrictEqual(transport.hints, []);
    assert.equal(store.desiredLocale?.formatLocale, 'pl');
    assert.equal(loadExplicitLocalePreference(storage), 'en');
  });

  it('persists new explicit commits, not initial hydration, duplicates or stale events', () => {
    const storage = new MemoryStorage();
    saveExplicitLocalePreference('en', storage);
    storage.writes.length = 0;
    const store = new LocalizationStore(BUILD);
    const transport = new LocalizationTransport();
    wireLocalizationSession(store, transport, storage);
    transport.join(committed('pl', 3));
    transport.committed(committed('pl', 3));
    transport.committed(committed('pl', 2));
    assert.deepStrictEqual(storage.writes, []);
    transport.committed(committed('de', 4));
    transport.committed(committed('de', 4));
    assert.deepStrictEqual(storage.writes, ['de']);
    saveExplicitLocalePreference('en', storage);
    transport.join(committed('pl', 3));
    transport.committed(committed('pl', 3));
    assert.equal(loadExplicitLocalePreference(storage), 'en');
  });

  it('accepts conversational changes without replacing the saved startup preference', () => {
    const storage = new MemoryStorage();
    saveExplicitLocalePreference('en', storage);
    const store = new LocalizationStore(BUILD);
    const transport = new LocalizationTransport();
    const candidate = wireLocalizationSession(store, transport, storage);
    transport.join(committed('en', 1), 'connection-1');
    const conversation = committed('fr', 2);
    conversation.locale.source = 'conversation';
    transport.committed(conversation);
    assert.equal(store.desiredLocale?.messageLocale, 'fr');
    assert.equal(loadExplicitLocalePreference(storage), 'en');
    assert.deepStrictEqual(candidate(), { locale: 'en', source: 'explicit' });

    transport.join(conversation, 'connection-2');
    assert.equal(store.desiredLocale?.messageLocale, 'fr');
    assert.equal(loadExplicitLocalePreference(storage), 'en');
  });

  it('uses navigator only when storage has no choice and keeps memory if unavailable', () => {
    const storage = new MemoryStorage();
    const store = new LocalizationStore(BUILD);
    const transport = new LocalizationTransport();
    const candidate = wireLocalizationSession(store, transport, storage);
    assert.deepStrictEqual(candidate(), { locale: store.navigatorLocale(), source: 'navigator' });
    saveExplicitLocalePreference('fr-CA', storage);
    assert.deepStrictEqual(candidate(), { locale: 'fr-CA', source: 'explicit' });
    storage.unavailable = true;
    assert.deepStrictEqual(candidate(), { locale: 'fr-CA', source: 'explicit' });
    storage.unavailable = false;
    storage.values.clear();
    assert.equal(candidate().source, 'navigator');
  });

  it('accepts a legacy initial notification as baseline without writing preference', () => {
    const storage = new MemoryStorage();
    const store = new LocalizationStore(BUILD);
    const transport = new LocalizationTransport();
    wireLocalizationSession(store, transport, storage);
    transport.join();
    transport.committed(committed('fr', 1));
    assert.deepStrictEqual(storage.writes, []);
    transport.committed(committed('de', 2));
    assert.deepStrictEqual(storage.writes, ['de']);
  });

  it('persists a manual switch even before the initial bundle arrives', () => {
    const storage = new MemoryStorage();
    const store = new LocalizationStore(BUILD);
    const transport = new LocalizationTransport();
    wireLocalizationSession(store, transport, storage);
    transport.join(committed('fr', 1));
    transport.committed(committed('de', 2));
    transport.bundleReady({
      catalogRevision: REVISION,
      messageLocale: 'fr',
      sessionLocaleRevision: 1,
      bundle: { locale: 'fr', messages: { home: 'Accueil' } },
    });
    assert.equal(loadExplicitLocalePreference(storage), 'de');
    assert.equal(store.getSnapshot().messageLocale, 'en');
    assert.equal(store.desiredLocale?.formatLocale, 'de');
  });

  it('keeps bundle delivery, retry and activation independent of admission', async () => {
    const storage = new MemoryStorage();
    const store = new LocalizationStore(BUILD);
    const transport = new LocalizationTransport();
    wireLocalizationSession(store, transport, storage);
    transport.join(committed('fr', 1));
    transport.sourceFallback({
      catalogRevision: REVISION,
      messageLocale: 'fr',
      sessionLocaleRevision: 1,
      reason: 'generation-failed',
    });
    assert.equal(store.getSnapshot().messageLocale, 'en');
    assert.equal(store.getSnapshot().transition.status, 'failed');
    await store.retryResolution();
    assert.deepStrictEqual(transport.hints, [{ locale: 'fr', activeBundle: undefined }]);
    transport.bundleReady({
      catalogRevision: REVISION,
      messageLocale: 'fr',
      sessionLocaleRevision: 1,
      bundle: { locale: 'fr', messages: { home: 'Accueil' } },
    });
    await store.acknowledgeInstalledActivation(
      store.getSnapshot().activationVersion,
      store.getSnapshot().activeIdentity,
    );
    assert.deepStrictEqual(transport.activations, [
      { catalogRevision: REVISION, messageLocale: 'fr', sessionLocaleRevision: 1 },
    ]);
  });
});

function committed(formatLocale: string, revision: number): LocaleCommittedParams {
  return {
    catalogRevision: REVISION,
    locale: {
      messageLocale: formatLocale,
      formatLocale,
      source: 'explicit',
      revision,
    },
  };
}
