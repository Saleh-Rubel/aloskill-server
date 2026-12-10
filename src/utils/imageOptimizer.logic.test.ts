import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import {
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_UPLOAD_BYTES,
  detectImageKind,
  guardUploadedImage,
  optimizeImage,
} from './imageOptimizer.logic.js';

/** A noisy photo-like image: compresses realistically, unlike a flat colour. */
const noisyImage = (width: number, height: number) => {
  const pixels = Buffer.alloc(width * height * 3);
  for (let i = 0; i < pixels.length; i += 1) {
    pixels[i] = (i * 7919 + (i >> 5) * 31) % 256;
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } });
};

void test('detectImageKind reads file signatures, not names', async () => {
  const jpeg = await noisyImage(10, 10).jpeg().toBuffer();
  const png = await noisyImage(10, 10).png().toBuffer();
  const webp = await noisyImage(10, 10).webp().toBuffer();
  assert.equal(detectImageKind(jpeg), 'jpeg');
  assert.equal(detectImageKind(png), 'png');
  assert.equal(detectImageKind(webp), 'webp');
  assert.equal(detectImageKind(Buffer.from('%PDF-1.7 hello')), null);
  assert.equal(detectImageKind(Buffer.alloc(0)), null);
});

void test('large JPEG is scaled to fit the max dimension and stays JPEG', async () => {
  const input = await noisyImage(4000, 3000).jpeg({ quality: 100 }).toBuffer();
  const result = await optimizeImage(input, 'jpeg');
  assert.equal(result.changed, true);
  assert.equal(result.width, MAX_IMAGE_DIMENSION);
  assert.equal(result.height, 1920);
  assert.equal(detectImageKind(result.buffer), 'jpeg');
  assert.ok(result.buffer.length < input.length);
});

void test('EXIF orientation is applied and metadata is stripped', async () => {
  const input = await noisyImage(300, 200)
    .jpeg({ quality: 100 })
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const result = await optimizeImage(input, 'jpeg');
  const meta = await sharp(result.buffer).metadata();
  assert.equal(meta.width, 200);
  assert.equal(meta.height, 300);
  assert.equal(meta.orientation, undefined);
  assert.equal(meta.exif, undefined);
});

void test('a small already-compressed image is kept as is', async () => {
  const input = await noisyImage(200, 200).webp({ quality: 30 }).toBuffer();
  const result = await optimizeImage(input, 'webp');
  assert.equal(result.changed, false);
  assert.equal(result.buffer, input);
});

void test('guardUploadedImage rejects fake images and oversized images', async () => {
  await assert.rejects(
    guardUploadedImage({ buffer: Buffer.from('not an image'), mimetype: 'image/png' }),
    /valid JPEG, PNG or WebP/
  );
  await assert.rejects(
    guardUploadedImage({ buffer: Buffer.from('<svg/>'), originalname: 'cover.jpg' }),
    /valid JPEG, PNG or WebP/
  );
  const tooBig = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.alloc(MAX_IMAGE_UPLOAD_BYTES),
  ]);
  await assert.rejects(
    guardUploadedImage({ buffer: tooBig, mimetype: 'image/jpeg' }),
    /MB or smaller/
  );
});

void test('guardUploadedImage leaves non-image files untouched', async () => {
  const pdf = Buffer.from('%PDF-1.7 hello');
  assert.equal(
    await guardUploadedImage({ buffer: pdf, mimetype: 'application/pdf', originalname: 'a.pdf' }),
    pdf
  );
});

void test('corrupt image data is a 400, not a server error', async () => {
  const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);
  await assert.rejects(optimizeImage(broken, 'jpeg'), (error: { statusCode?: number }) => {
    assert.equal(error.statusCode, 400);
    return true;
  });
});
