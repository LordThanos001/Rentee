import assert from 'node:assert';
import { describe, it } from 'node:test';
import type { SessionPresentationLocale } from '../../../../../shared/index.ts';
import { SetSessionLocaleSchema, SetSessionLocaleTool } from './set-session-locale.tool.ts';
import type { SessionLocaleRuntime } from '../../messaging/session-locale-runtime.ts';
import { SessionLocaleController } from '../../../ws/session-locale.controller.ts';
import { createLocaleRoleTools } from '../../../ws/voice-tools.ts';

class Runtime implements SessionLocaleRuntime {
  proposed: { locale: string; source: 'explicit' | 'conversation' } | null = null;
  status: ReturnType<SessionLocaleRuntime['stableUi']> = {
    status: 'pending',
    attachmentCount: 1,
  };

  async propose(
    locale: string,
    source: 'explicit' | 'conversation',
  ): Promise<SessionPresentationLocale> {
    this.proposed = { locale, source };
    return { messageLocale: locale, formatLocale: locale, source, revision: 2 };
  }

  current(): SessionPresentationLocale {
    return { messageLocale: 'en', formatLocale: 'en', source: 'default', revision: 0 };
  }

  stableUi(): ReturnType<SessionLocaleRuntime['stableUi']> {
    return this.status;
  }

  format(messageId: string): string {
    return messageId;
  }
}

describe('SetSessionLocaleTool', () => {
  it('shares text and voice language changes without waiting for interface translations', async () => {
    const controller = new SessionLocaleController({ sourceLocale: 'en' });
    const runtime: SessionLocaleRuntime = {
      current: () => controller.current,
      propose: (locale, source) => controller.propose(locale, source),
      stableUi: () => ({ status: 'pending', attachmentCount: 1 }),
      format: (messageId) => messageId,
    };
    const text = new SetSessionLocaleTool(runtime);
    const voice = createLocaleRoleTools({
      hasScreen: true,
      liveVoiceLocale: true,
      propose: runtime.propose,
    });
    await text.execute({ locale: 'en', evidence: 'explicit' });
    const spoken = await voice.execute('set_session_locale', {
      locale: 'fr',
      evidence: 'conversation',
    });
    assert.equal(spoken?.outcome.status, 'completed');
    assert.equal(runtime.current().messageLocale, 'fr');
    const written = await text.execute({ locale: 'pl', evidence: 'conversation' });
    assert.deepStrictEqual(JSON.parse(String(written.output)), {
      committed: { messageLocale: 'pl', formatLocale: 'pl', source: 'conversation', revision: 3 },
      stableUi: { status: 'pending', attachmentCount: 1 },
    });
  });

  it('accepts only locale intent and rejects visitor-supplied shared wording', () => {
    assert.strictEqual(
      SetSessionLocaleSchema.safeParse({ locale: 'fr-CA', evidence: 'explicit' }).success,
      true,
    );
    assert.strictEqual(
      SetSessionLocaleSchema.safeParse({ locale: 'fr-ca', evidence: 'explicit' }).success,
      false,
    );
    assert.strictEqual(
      SetSessionLocaleSchema.safeParse({ locale: 'fr', evidence: 'guess' }).success,
      false,
    );
    assert.strictEqual(
      SetSessionLocaleSchema.safeParse({
        locale: 'fr',
        evidence: 'explicit',
        translatedButton: 'Envoyer',
      }).success,
      false,
    );
  });

  it('commits through the shared runtime and reports pending UI truthfully', async () => {
    const runtime = new Runtime();
    const result = await new SetSessionLocaleTool(runtime).execute({
      locale: 'fr',
      evidence: 'explicit',
    });
    assert.deepStrictEqual(runtime.proposed, { locale: 'fr', source: 'explicit' });
    assert.deepStrictEqual(JSON.parse(String(result.output)), {
      committed: { messageLocale: 'fr', formatLocale: 'fr', source: 'explicit', revision: 2 },
      stableUi: runtime.status,
    });
  });

  it('distinguishes acknowledged UI from source fallback', async () => {
    const runtime = new Runtime();
    runtime.status = { status: 'active', attachmentCount: 1 };
    const active = await new SetSessionLocaleTool(runtime).execute({
      locale: 'de',
      evidence: 'conversation',
    });
    assert.deepStrictEqual(JSON.parse(String(active.output)).stableUi, runtime.status);

    runtime.status = {
      status: 'source-fallback',
      attachmentCount: 1,
      reason: 'generation-failed',
    };
    const fallback = await new SetSessionLocaleTool(runtime).execute({
      locale: 'de',
      evidence: 'conversation',
    });
    assert.deepStrictEqual(JSON.parse(String(fallback.output)).stableUi, runtime.status);
  });
});
