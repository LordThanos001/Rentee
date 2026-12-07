import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MockLanguageModelV3 } from 'ai/test';
import NanoBananaToolModel from './nanobanana-tool.model.ts';
import { PublicCdnUploadService } from '../../../services/public-cdn-upload.service.ts';

for (const outcome of ['image', 'empty', 'upload-error'] as const) {
  test(`image activity uses only the uploaded public result: ${outcome}`, async (t) => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content:
          outcome === 'empty'
            ? [{ type: 'text', text: 'No image' }]
            : [
                {
                  type: 'file',
                  mediaType: 'image/png',
                  data: Buffer.from('fixture').toString('base64'),
                },
              ],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        warnings: [],
      }),
    });
    const cdn = new PublicCdnUploadService({
      apiBaseUrl: 'https://example.com',
      accessKey: 'unused',
    });
    const upload = t.mock.method(cdn, 'upload', async () => {
      if (outcome === 'upload-error') {
        throw new Error('Upload failed');
      }
      return 'https://cdn.example.com/generated.png';
    });
    const tool = new NanoBananaToolModel({
      modelProvider: { getModel: async () => model },
      cdnUploadService: cdn,
    });
    const execute = () =>
      tool.execute(
        { prompt: 'Private image instructions', imageSize: '1K', aspectRatio: '1:1' },
        { runner: { state: undefined }, toolCallId: 'image-call' },
      );
    assert.equal(tool.activityKind, 'image');
    assert.equal(tool.getComponentName(), null);
    if (outcome === 'upload-error') {
      await assert.rejects(execute, /Upload failed/);
      return;
    }
    const result = await execute();
    if (outcome === 'empty') {
      assert.equal(result.uiProps, undefined);
      assert.equal(upload.mock.callCount(), 0);
      return;
    }
    assert.equal(result.output, 'https://cdn.example.com/generated.png');
    assert.deepEqual(result.uiProps, { imageUrl: 'https://cdn.example.com/generated.png' });
    assert.equal(upload.mock.callCount(), 1);
  });
}
