import assert from 'node:assert';
import { describe, it } from 'node:test';

import { admitSessionLocale, bindRequestsToReadyContext } from './request-readiness.ts';
import { SessionLocaleController } from './session-locale.controller.ts';
import type { AttachmentLocale } from '../../../shared/localization.ts';

function admission(
  options: {
    channel?: 'ws' | 'voice';
    timeoutMs?: number;
    signal?: AbortSignal;
    query?: URLSearchParams;
  } = {},
) {
  const locale = new SessionLocaleController({ sourceLocale: 'en' });
  const context = {
    get presentationLocale() {
      return locale.current;
    },
  };
  const ready = Promise.withResolvers<typeof context>();
  const restore = async (_session: typeof context, candidate: AttachmentLocale) => {
    await locale.restore(candidate);
  };
  const params = {
    sessionReady: ready.promise,
    restore,
    query: options.query ?? new URLSearchParams('locale=fr-CA&localeSource=explicit'),
    signal: options.signal ?? new AbortController().signal,
    sessionKey: 'session',
    connectionId: 'attachment',
    channel: options.channel ?? 'ws',
    timeoutMs: options.timeoutMs ?? 1_000,
  };
  return { context, locale, ready, params };
}

describe('language admission', () => {
  for (const channel of ['ws', 'voice'] as const) {
    it(channel + ' cannot answer until authority is committed, without a bundle wait', async () => {
      const test = admission({ channel });
      const durable = Promise.withResolvers<void>();
      const admitted = admitSessionLocale({
        ...test.params,
        restore: async (session, candidate) => {
          await durable.promise;
          await test.params.restore(session, candidate);
        },
      });
      const answers: string[] = [];
      let send: (request: string) => Promise<unknown> = async () => {
        throw new Error('not registered');
      };
      bindRequestsToReadyContext<typeof test.context, string, unknown>(
        (handler) => {
          send = handler;
        },
        admitted,
        (session, request) => {
          answers.push(session.presentationLocale.formatLocale);
          return request;
        },
      );
      const answer = send('hello');
      test.ready.resolve(test.context);
      await Promise.resolve();
      assert.deepStrictEqual(answers, []);
      durable.resolve();
      assert.equal(await answer, 'hello');
      assert.deepStrictEqual(answers, ['fr-CA']);
    });
  }

  for (const order of [['ws', 'voice'], ['voice', 'ws'], ['parallel']] as const) {
    it('shares committed language across attachment order ' + order.join(','), async () => {
      const test = admission();
      test.ready.resolve(test.context);
      const attach = (channel: 'ws' | 'voice') => admitSessionLocale({ ...test.params, channel });
      if (order[0] === 'parallel') {
        await Promise.all([attach('ws'), attach('voice')]);
      } else {
        await attach(order[0]);
        await attach(order[1]);
      }
      assert.equal(test.locale.current.formatLocale, 'fr-CA');
      assert.equal(test.locale.current.revision, 1);
    });
  }

  for (const failure of ['timeout', 'disconnect', 'shutdown'] as const) {
    it('never resumes a request after ' + failure + ' and late session readiness', async () => {
      const closed = new AbortController();
      const test = admission({ signal: closed.signal, timeoutMs: 15 });
      const admitted = admitSessionLocale(test.params);
      let handled = false;
      let send: (request: string) => Promise<unknown> = async () => {
        throw new Error('not registered');
      };
      bindRequestsToReadyContext(
        (handler) => {
          send = handler;
        },
        admitted,
        () => {
          handled = true;
        },
      );
      const failed = assert.rejects(send('hello'));
      if (failure !== 'timeout') {
        closed.abort();
      }
      await failed;
      test.ready.resolve(test.context);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(handled, false);
      assert.equal(test.locale.current.source, 'default');
    });
  }

  it('does not cancel or race an in-flight durable commit after its caller times out', async () => {
    const test = admission({ timeoutMs: 15 });
    const durable = Promise.withResolvers<void>();
    test.ready.resolve(test.context);
    const admitted = admitSessionLocale({
      ...test.params,
      restore: async (session, candidate) => {
        await durable.promise;
        await test.params.restore(session, candidate);
      },
    });
    await assert.rejects(admitted, /timed out/);
    durable.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(test.locale.current.formatLocale, 'fr-CA');
    assert.equal((await admitSessionLocale(test.params)).presentationLocale.formatLocale, 'fr-CA');
  });

  it('validates input after authorization and preserves the original refusal', async () => {
    const test = admission({ query: new URLSearchParams('locale=bad') });
    const refused = new Error('Session access refused');
    test.ready.reject(refused);
    await assert.rejects(admitSessionLocale(test.params), (error) => error === refused);
    await assert.rejects(
      admitSessionLocale({ ...test.params, sessionReady: Promise.resolve(test.context) }),
      /Invalid attachment locale/,
    );
    assert.equal(test.locale.current.source, 'default');
  });

  it('preserves legacy behavior without a candidate and propagates persistence failure', async () => {
    const test = admission({ query: new URLSearchParams() });
    test.ready.resolve(test.context);
    const session = await admitSessionLocale(test.params);
    assert.equal(session.presentationLocale.source, 'default');
    await assert.rejects(
      admitSessionLocale({
        ...test.params,
        query: new URLSearchParams('locale=fr&localeSource=explicit'),
        restore: async () => {
          throw new Error('storage unavailable');
        },
      }),
      /storage unavailable/,
    );
  });
});

describe('bindRequestsToReadyContext', () => {
  it('registers synchronously and holds an early request until context is ready', async () => {
    let releaseContext: (context: { sessionKey: string }) => void = () => {};
    const contextReady = new Promise<{ sessionKey: string }>((resolve) => {
      releaseContext = resolve;
    });
    let registeredHandler: ((request: { method: string }) => Promise<unknown>) | null = null;
    const handled: string[] = [];
    const boundContext = bindRequestsToReadyContext<
      { sessionKey: string },
      { method: string },
      unknown
    >(
      (handler) => {
        registeredHandler = handler;
      },
      contextReady,
      (context, request: { method: string }) => {
        handled.push(request.method);
        return { sessionKey: context.sessionKey };
      },
    );

    assert.notStrictEqual(registeredHandler, null);
    const response = registeredHandler({ method: 'session.info' });
    await Promise.resolve();
    assert.deepStrictEqual(handled, []);

    releaseContext({ sessionKey: 'session-1' });
    assert.deepStrictEqual(await response, { sessionKey: 'session-1' });
    assert.deepStrictEqual(await boundContext, { sessionKey: 'session-1' });
    assert.deepStrictEqual(handled, ['session.info']);
  });
});
