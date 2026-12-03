/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import { AppError } from '../../middleware/errorHandler.js';
import ResponseHandler from '../../utils/response.js';
import { courseService } from './course.service.js';

/**
 * Public upload used only by instructor sign-up (profile photo), before the
 * user has an account or access token. Everything else must use the
 * authenticated /course/instructor-file-upload.
 *
 * Because it is public it is deliberately narrow:
 * - images only (JPEG, PNG, WebP), checked by MIME type AND file signature
 * - 5 MB max, one file
 * - 10 uploads per IP per hour
 * - the storage folder is chosen by the server, never by the client
 */

const MAX_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

export const signupUploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, message: 'Too many uploads. Please try again later.' },
});

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MIME.has(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new AppError('Only JPEG, PNG or WebP images are allowed.', 400));
    }
  },
});

export const signupImageUpload = (req: Request, res: Response, next: NextFunction) => {
  imageUpload.single('file')(req, res, error => {
    if (error instanceof multer.MulterError) {
      next(
        new AppError(
          error.code === 'LIMIT_FILE_SIZE' ? 'Image must be 5 MB or smaller.' : error.message,
          400
        )
      );
      return;
    }
    next(error);
  });
};

/** Checks the first bytes so a renamed non-image can't pass as image/png. */
const looksLikeImage = (buffer: Buffer) => {
  const isJpeg =
    buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng =
    buffer.length > 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isWebp =
    buffer.length > 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  return isJpeg || isPng || isWebp;
};

export const uploadSignupImage = async (req: Request, res: Response) => {
  if (!req.file?.buffer || !looksLikeImage(req.file.buffer)) {
    throw new AppError('Please upload a valid JPEG, PNG or WebP image.', 400);
  }
  const url = await courseService.createFileToBunny(req, `instructor-signup/${randomUUID()}`);
  ResponseHandler.ok(res, 'File created in bunny storage', url);
};
