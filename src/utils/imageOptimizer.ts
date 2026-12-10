import { AppError } from '../middleware/errorHandler.js';
import {
  ImageUploadError,
  guardUploadedImage as guardLogic,
  optimizeImage as optimizeLogic,
  type ImageKind,
  type OptimizedImage,
} from './imageOptimizer.logic.js';

export {
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_UPLOAD_BYTES,
  detectImageKind,
  type ImageKind,
} from './imageOptimizer.logic.js';

/** Turns image problems into 400 responses with a readable message. */
const asAppError = (error: unknown): never => {
  if (error instanceof ImageUploadError) {
    throw new AppError(error.message, 400);
  }
  throw error;
};

export const optimizeImage = (input: Buffer, kind: ImageKind): Promise<OptimizedImage> =>
  optimizeLogic(input, kind).catch(asAppError);

export const guardUploadedImage = (file: Parameters<typeof guardLogic>[0]): Promise<Buffer> =>
  guardLogic(file).catch(asAppError);
