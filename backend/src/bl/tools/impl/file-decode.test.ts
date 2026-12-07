import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import { decodesFully } from './file-decode.ts';

async function gradient(format: 'png' | 'jpeg'): Promise<Buffer> {
  const width = 320;
  const height = 240;
  const pixels = Buffer.alloc(width * height * 3);
  for (let index = 0; index < pixels.length; index++) {
    pixels[index] = (index * 7919) % 251;
  }
  const image = sharp(pixels, { raw: { width, height, channels: 3 } });
  return format === 'png' ? image.png().toBuffer() : image.jpeg({ quality: 95 }).toBuffer();
}

function longAnimation(frames: number): Buffer {
  const u16 = (value: number) => [value & 0xff, value >> 8];
  const bytes = [...Buffer.from('GIF89a'), ...u16(1568), ...u16(1568), 0x80, 0, 0, 0, 0, 0];
  bytes.push(255, 255, 255);
  for (let frame = 0; frame < frames; frame++) {
    bytes.push(0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00);
    bytes.push(
      0x2c,
      ...u16(0),
      ...u16(0),
      ...u16(1),
      ...u16(1),
      0x00,
      0x02,
      0x02,
      0x44,
      0x01,
      0x00,
    );
  }
  bytes.push(0x3b);
  return Buffer.from(bytes);
}

describe('decodesFully', () => {
  it('accepts a valid animation whose frames together exceed the pixel limit', async () => {
    const gif = longAnimation(112);
    const { width, pages } = await sharp(gif).metadata();
    assert.ok(
      width && pages && width * width * pages > 268_402_689,
      'frames must exceed the limit',
    );

    assert.equal(await decodesFully(new Uint8Array(gif)), true);
  });

  it('accepts intact images and rejects ones cut off mid-pixels', async () => {
    const png = await gradient('png');
    const jpeg = await gradient('jpeg');
    const cutPng = png.subarray(0, Math.floor(png.length * 0.54));
    const cutJpeg = jpeg.subarray(0, Math.floor(jpeg.length * 0.54));
    assert.equal((await sharp(cutPng).metadata()).width, 320, 'the cut PNG header must still read');

    assert.deepStrictEqual(
      [
        await decodesFully(new Uint8Array(png)),
        await decodesFully(new Uint8Array(jpeg)),
        await decodesFully(new Uint8Array(cutPng)),
        await decodesFully(new Uint8Array(cutJpeg)),
      ],
      [true, true, false, false],
    );
  });
});
