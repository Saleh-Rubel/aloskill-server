import sharp, { type Metadata, type OutputInfo } from 'sharp';

/**
 * Server-side guard for every image that is stored in Bunny Storage.
 *
 * The browser already resizes and compresses images before upload, but that
 * step can be skipped by anyone calling the API directly, so this is the layer
 * that actually protects storage:
 * - images are capped at MAX_IMAGE_UPLOAD_BYTES before processing
 * - JPEG / PNG / WebP are checked by their first bytes, not the claimed type
 * - they are scaled down to fit MAX_IMAGE_DIMENSION and re-encoded in the SAME
 *   format (so file names, extensions and download names stay correct)
 * - metadata (EXIF, including phone GPS location) is removed
 */

/** A problem with the uploaded image itself: always shown to the user as a 400. */
export class ImageUploadError extends Error {
  readonly statusCode = 400;
}

export const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 2560;
/** Rejects "decompression bombs": tiny files that expand to huge bitmaps. */
const MAX_INPUT_PIXELS = 50_000_000;

export type ImageKind = 'jpeg' | 'png' | 'webp';

// The VPS is small: no libvips cache and one thread per image keeps memory flat.
sharp.cache(false);
sharp.concurrency(1);

/** Identifies JPEG, PNG and WebP by their file signature. */
export function detectImageKind(buffer: Buffer): ImageKind | null {
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg';
  }
  if (
    buffer.length > 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'png';
  }
  if (
    buffer.length > 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

const RASTER_MIME = new Set(['image/jpeg', 'image/jpg', 'image/pjpeg', 'image/png', 'image/webp']);

export type OptimizedImage = {
  buffer: Buffer;
  kind: ImageKind;
  width: number;
  height: number;
  /** False when the original was kept because re-encoding would not help. */
  changed: boolean;
};

/**
 * Scales an image down to fit MAX_IMAGE_DIMENSION and re-compresses it in its
 * own format. Returns the original bytes when the result would not be smaller
 * and no resize was needed. Throws ImageUploadError for unreadable images.
 */
export async function optimizeImage(
  input: Buffer,
  kind: ImageKind,
  maxDimension = MAX_IMAGE_DIMENSION
): Promise<OptimizedImage> {
  let meta: Metadata;
  try {
    meta = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  } catch {
    throw new ImageUploadError('This image could not be read. Please upload a different file.');
  }
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (!width || !height || width * height > MAX_INPUT_PIXELS) {
    throw new ImageUploadError('This image is too large to process. Please use a smaller image.');
  }

  // Animated WebP: re-encoding would keep only the first frame, so keep it as is.
  if ((meta.pages ?? 1) > 1) {
    return { buffer: input, kind, width, height, changed: false };
  }

  // EXIF orientation 5-8 means the stored pixels are rotated 90 degrees.
  const rotated = (meta.orientation ?? 1) >= 5;
  const displayWidth = rotated ? height : width;
  const displayHeight = rotated ? width : height;
  const needsResize = displayWidth > maxDimension || displayHeight > maxDimension;

  let pipeline = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
    .rotate()
    .resize({
      width: maxDimension,
      height: maxDimension,
      fit: 'inside',
      withoutEnlargement: true,
    });
  if (kind === 'jpeg') {
    pipeline = pipeline.jpeg({ quality: 80, mozjpeg: true });
  } else if (kind === 'png') {
    // Lossless: PNGs here are mostly screenshots and diagrams.
    pipeline = pipeline.png({ compressionLevel: 9, adaptiveFiltering: true, effort: 7 });
  } else {
    pipeline = pipeline.webp({ quality: 80, effort: 4 });
  }

  let output: { data: Buffer; info: OutputInfo };
  try {
    output = await pipeline.toBuffer({ resolveWithObject: true });
  } catch {
    throw new ImageUploadError(
      'This image could not be processed. Please upload a different file.'
    );
  }

  if (!needsResize && output.data.length >= input.length) {
    return { buffer: input, kind, width: displayWidth, height: displayHeight, changed: false };
  }
  return {
    buffer: output.data,
    kind,
    width: output.info.width,
    height: output.info.height,
    changed: true,
  };
}

/**
 * Applies the image rules to an uploaded file. Non-image files are returned
 * unchanged. Files that say they are JPEG/PNG/WebP must really be one.
 */
export async function guardUploadedImage(file: {
  buffer: Buffer;
  mimetype?: string;
  originalname?: string;
}): Promise<Buffer> {
  const kind = detectImageKind(file.buffer);
  const claimsRaster =
    RASTER_MIME.has((file.mimetype ?? '').toLowerCase()) ||
    /\.(jpe?g|png|webp)$/i.test(file.originalname ?? '');

  if (!kind) {
    if (claimsRaster) {
      throw new ImageUploadError('Please upload a valid JPEG, PNG or WebP image.');
    }
    if ((file.mimetype ?? '').startsWith('image/') && file.buffer.length > MAX_IMAGE_UPLOAD_BYTES) {
      throw new ImageUploadError(
        `Images must be ${MAX_IMAGE_UPLOAD_BYTES / 1024 / 1024} MB or smaller.`
      );
    }
    return file.buffer;
  }
  if (file.buffer.length > MAX_IMAGE_UPLOAD_BYTES) {
    throw new ImageUploadError(
      `Images must be ${MAX_IMAGE_UPLOAD_BYTES / 1024 / 1024} MB or smaller.`
    );
  }
  return (await optimizeImage(file.buffer, kind)).buffer;
}
