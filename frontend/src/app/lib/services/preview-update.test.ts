import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../../../../static/livereload.js', import.meta.url), 'utf8');

function preview() {
  let now = 0;
  let timerId = 0;
  let reloads = 0;
  let errors: Array<{ text: string }> = [];
  const timers = new Map<number, { at: number; callback: () => void }>();
  const statuses: Status[] = [];
  class Status {
    state = '';
    destroyed = false;
    constructor() {
      statuses.push(this);
    }
    update(state: string) {
      this.state = state;
    }
    destroy() {
      this.destroyed = true;
    }
  }
  class Source extends EventTarget {
    static all: Source[] = [];
    readyState = 1;
    onerror: (() => void) | null = null;
    onopen: (() => void) | null = null;
    constructor() {
      super();
      Source.all.push(this);
    }
    close() {
      this.readyState = 2;
    }
    send(type: string, data: object) {
      this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
    }
    disconnect() {
      this.readyState = 2;
      this.onerror?.();
      this.dispatchEvent(new Event('error'));
    }
  }
  const window: {
    addEventListener: () => void;
    PreviewUpdateStatus: typeof Status;
    createErrorOverlay: (incoming: Array<{ text: string }>) => () => void;
    DevTools?: { HotReload: { init: () => void; cleanup: () => void } };
  } = {
    addEventListener() {},
    PreviewUpdateStatus: Status,
    createErrorOverlay(incoming) {
      errors = incoming;
      return () => {
        errors = [];
      };
    },
  };
  runInNewContext(script, {
    window,
    document: { readyState: 'loading', addEventListener() {} },
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    EventSource: Source,
    performance: { now: () => now },
    fetch: async () => ({ ok: true }),
    location: {
      reload() {
        reloads += 1;
      },
    },
    setInterval() {
      return 0;
    },
    clearInterval() {},
    setTimeout(callback: () => void, ms: number) {
      const id = ++timerId;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
  });
  const hotReload = window.DevTools?.HotReload;
  assert.ok(hotReload);
  hotReload.init();
  const source = Source.all.at(-1);
  assert.ok(source);
  return {
    statuses,
    source,
    sources: Source.all,
    status(status: string) {
      source.send('serverStatus', { status });
    },
    result(sourceName: string, messages: string[] = []) {
      source.send('build-result', {
        source: sourceName,
        errors: messages.map((text) => ({ text })),
      });
    },
    get reloads() {
      return reloads;
    },
    get errors() {
      return errors;
    },
    advance(ms: number) {
      const target = now + ms;
      while (true) {
        const next = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        const [id, timer] = next;
        now = timer.at;
        timers.delete(id);
        timer.callback();
      }
      now = target;
    },
    cleanup() {
      hotReload.cleanup();
    },
  };
}

it('keeps one component through build, normal shutdown, starting, and duplicate status events', () => {
  const p = preview();
  p.status('started');
  assert.equal(p.reloads, 0);
  assert.equal(p.statuses.length, 0);
  for (const status of [
    'build_in_progress',
    'stopped',
    'build_in_progress',
    'starting',
    'starting',
  ]) {
    p.status(status);
    assert.equal(p.statuses.length, 1);
    assert.equal(p.statuses[0].state, status === 'starting' ? 'starting' : 'build_in_progress');
    assert.equal(p.statuses[0].destroyed, false);
  }
  p.status('started');
  p.status('started');
  assert.equal(p.statuses[0].destroyed, true);
  p.advance(500);
  assert.equal(p.reloads, 1);
  p.cleanup();
});

it('keeps errors by build target and never hides an unresolved error with progress or other success', () => {
  const p = preview();
  p.status('build_in_progress');
  p.result('client', ['Invalid component']);
  assert.equal(p.statuses[0].destroyed, true);
  p.status('starting');
  p.result('server');
  p.status('started');
  assert.equal(p.errors[0]?.text, 'Invalid component');
  assert.equal(p.statuses.length, 1);
  assert.equal(p.reloads, 0);
  p.result('server', ['Invalid server']);
  assert.equal(p.errors.length, 2);
  p.result('client');
  assert.equal(p.errors[0]?.text, 'Invalid server');
  assert.equal(p.reloads, 0);
  p.result('server');
  assert.equal(p.errors.length, 0);
  p.status('starting');
  p.status('started');
  p.advance(500);
  assert.equal(p.reloads, 1);
  p.cleanup();
});

it('bounds progress without extending the deadline on duplicate phases or normal shutdown', () => {
  const p = preview();
  p.status('build_in_progress');
  p.advance(59_000);
  p.status('stopped');
  p.status('build_in_progress');
  p.advance(1_000);
  assert.equal(p.statuses[0].state, 'delayed');
  p.status('starting');
  assert.equal(p.statuses[0].state, 'starting');
  p.status('stopped');
  assert.equal(p.statuses[0].state, 'unavailable');
  p.status('crashed');
  assert.equal(p.statuses[0].state, 'crashed');
  p.cleanup();
  p.advance(120_000);
  assert.equal(p.statuses.length, 1);
});

it('restores routine status when a server error clears while the process is still starting', () => {
  const p = preview();
  p.result('server', ['Invalid server']);
  p.status('starting');
  assert.equal(p.statuses.length, 0);
  p.result('server');
  assert.equal(p.errors.length, 0);
  assert.equal(p.statuses[0].state, 'starting');
  p.status('started');
  assert.equal(p.statuses[0].destroyed, true);
  p.cleanup();
});

it('reconnects silently without creating a status while the server is healthy or unknown', () => {
  for (const knownStatus of [false, true]) {
    const p = preview();
    if (knownStatus) {
      p.status('started');
    }
    p.source.disconnect();
    p.advance(60_000);
    assert.equal(p.statuses.length, 0);
    assert.equal(p.reloads, 0);
    const replacement = p.sources.at(-1);
    assert.ok(replacement);
    replacement.send('serverStatus', { status: 'started', type: 'initial' });
    p.advance(500);
    assert.equal(p.statuses.length, 0);
    assert.equal(p.reloads, 0);
    p.cleanup();
  }
});

it('clears progress on disconnect and restores it only after a server status arrives', () => {
  const p = preview();
  p.status('build_in_progress');
  p.source.disconnect();
  assert.equal(p.statuses[0].destroyed, true);
  p.advance(60_000);
  assert.equal(p.statuses.length, 1);
  const replacement = p.sources.at(-1);
  assert.ok(replacement);
  assert.notEqual(replacement, p.source);
  replacement.send('serverStatus', { status: 'starting', type: 'initial' });
  assert.equal(p.statuses.length, 2);
  assert.equal(p.statuses[1].state, 'starting');
  replacement.send('serverStatus', { status: 'started' });
  assert.equal(p.statuses[1].destroyed, true);
  p.advance(500);
  assert.equal(p.reloads, 1);
  p.cleanup();
  assert.equal(replacement.readyState, 2);
});

it('retains known build errors during a silent reconnect', () => {
  const p = preview();
  p.result('client', ['Invalid component']);
  p.source.disconnect();
  p.advance(60_000);
  assert.equal(p.errors[0]?.text, 'Invalid component');
  assert.equal(p.statuses.length, 0);
  assert.equal(p.reloads, 0);
  p.cleanup();
});

it('waits for server readiness before applying a client build and does not reload on the next initial snapshot', () => {
  const p = preview();
  p.status('started');
  p.status('build_in_progress');
  p.result('client');
  p.advance(1000);
  assert.equal(p.reloads, 0);
  p.status('stopped');
  p.status('starting');
  p.advance(1000);
  assert.equal(p.reloads, 0);
  p.status('started');
  p.advance(499);
  assert.equal(p.reloads, 0);
  p.advance(1);
  assert.equal(p.reloads, 1);
  p.cleanup();
  const next = preview();
  next.status('started');
  next.advance(2000);
  assert.equal(next.reloads, 0);
  next.cleanup();
});

it('coalesces server readiness followed closely by client completion', () => {
  const p = preview();
  p.status('starting');
  p.status('started');
  p.advance(250);
  p.result('client');
  p.advance(499);
  assert.equal(p.reloads, 0);
  p.advance(1);
  assert.equal(p.reloads, 1);
  p.result('client');
  p.advance(2000);
  assert.equal(p.reloads, 1);
  p.cleanup();
});

it('coalesces client-only completions without showing server progress and caps a continuous burst', () => {
  const p = preview();
  p.status('started');
  for (let i = 0; i < 5; i += 1) {
    assert.equal(p.reloads, 0);
    p.result('client');
    p.advance(400);
  }
  assert.equal(p.reloads, 1);
  assert.equal(p.statuses.length, 0);
  p.cleanup();
});

it('does not postpone pending refresh for duplicate healthy snapshots', () => {
  const p = preview();
  p.status('started');
  p.result('client');
  p.advance(250);
  p.status('started');
  p.advance(250);
  assert.equal(p.reloads, 1);
  p.cleanup();
});

it('cancels the timer when another server build begins and resumes after readiness', () => {
  const p = preview();
  p.status('started');
  p.result('client');
  p.advance(250);
  p.status('build_in_progress');
  p.advance(3000);
  assert.equal(p.reloads, 0);
  p.status('starting');
  p.status('started');
  p.advance(500);
  assert.equal(p.reloads, 1);
  p.cleanup();
});

it('waits for an initial status and retains pending refresh through errors', () => {
  const p = preview();
  p.result('client');
  p.advance(1000);
  assert.equal(p.reloads, 0);
  p.status('started');
  p.advance(250);
  p.result('server', ['Server error']);
  p.advance(2000);
  assert.equal(p.reloads, 0);
  p.result('server');
  p.advance(500);
  assert.equal(p.reloads, 1);
  p.cleanup();
});

it('retains pending refresh through disconnection and cancels it on cleanup', () => {
  const p = preview();
  p.status('started');
  p.result('client');
  p.advance(250);
  p.source.disconnect();
  p.advance(2000);
  assert.equal(p.reloads, 0);
  assert.equal(p.statuses.length, 0);
  const replacement = p.sources.at(-1);
  assert.ok(replacement);
  replacement.send('serverStatus', { status: 'started', type: 'initial' });
  p.advance(499);
  assert.equal(p.reloads, 0);
  p.cleanup();
  p.advance(2000);
  assert.equal(p.reloads, 0);
});
