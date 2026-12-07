import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

async function source(path: string): Promise<string> {
  return readFile(new URL(path, import.meta.url), 'utf8');
}

describe('browser presentation target contract', () => {
  it('captures the visible stage surface for typed and recorded-audio sends', async () => {
    const shell = await source('./useStageController.ts');
    assert.match(shell, /sendMessage[\s\S]*presentationTargetForStage\(view\)/);
    assert.match(shell, /sendAudio[\s\S]*presentationTargetForStage\(view\)/);
  });

  it('keeps first open explicitly targetless', async () => {
    const messagesStore = await source('../messaging/MessagesStore.ts');
    const welcome = messagesStore.slice(messagesStore.indexOf('private async sendWelcomeMessage'));
    assert.doesNotMatch(welcome.slice(0, welcome.indexOf('clearMessages()')), /presentationTarget/);
  });

  it('binds surface actions and block intents to their originating surface', async () => {
    const [renderer, intent] = await Promise.all([
      source('../a2ui/SurfaceRenderer.tsx'),
      source('../a2ui/blocks/use-send-intent.ts'),
    ]);
    assert.match(renderer, /presentationTarget:\s*\{ surfaceId, .*contentId/);
    assert.match(intent, /surface\?\.sendIntent\(intent\)/);
  });

  it('threads the target unchanged through store, manager, client, and wire request', async () => {
    const [store, manager, client] = await Promise.all([
      source('../messaging/MessagesStore.ts'),
      source('../services/websocket-manager.ts'),
      source('../services/websocket-client.ts'),
    ]);
    assert.match(store, /presentationTarget:\s*props\.presentationTarget/);
    assert.match(manager, /presentationTarget:\s*options\?\.presentationTarget/);
    assert.match(
      client,
      /method:\s*'message\.send'[\s\S]*presentationTarget:\s*options\?\.presentationTarget/,
    );
  });
});
