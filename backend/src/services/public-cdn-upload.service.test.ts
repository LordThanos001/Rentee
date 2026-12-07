import { it } from 'node:test';
import assert from 'node:assert/strict';
import { PublicCdnUploadService } from './public-cdn-upload.service.ts';

it('uploads exactly the supplied view, including shared backing buffers', async (t) => {
  const bytes = new Uint8Array(new SharedArrayBuffer(6));
  bytes.set([99, 1, 2, 3, 4, 99]);
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.ok(init.body instanceof FormData);
    const file = init.body.get('file');
    assert.ok(file instanceof Blob);
    assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [1, 2, 3, 4]);
    assert.equal(file.type, 'application/octet-stream');
    return Response.json({ success: true, url: 'https://cdn.example/file.bin' });
  });
  const service = new PublicCdnUploadService({
    apiBaseUrl: 'https://api.example',
    accessKey: 'test',
  });
  assert.equal(
    await service.upload(bytes.subarray(1, 5), 'application/octet-stream', 'file.bin'),
    'https://cdn.example/file.bin',
  );
});
