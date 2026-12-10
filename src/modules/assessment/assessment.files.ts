/* eslint-disable @typescript-eslint/explicit-function-return-type */
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { getDatabaseClient as db } from '../../config/database.js';
import { config } from '../../config/env.js';
import { AppError } from '../../middleware/errorHandler.js';
import { assertCourseEditor, identity } from '../course/video.service.js';
import { detectImageKind, optimizeImage } from '../../utils/imageOptimizer.js';
import { studentLesson, type AssignmentConfig } from './assessment.service.js';

export const MAX_ASSIGNMENT_FILE_BYTES = 10 * 1024 * 1024;
const mimeTypes: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function validateFile(
  name: string,
  bytes: Buffer
): { name: string; mimeType: string; extension: string } {
  const extension = extname(name).toLowerCase();
  const mimeType = mimeTypes[extension];
  if (!mimeType || bytes.length === 0 || bytes.length > MAX_ASSIGNMENT_FILE_BYTES) {
    throw new AppError('Upload a PDF, text, image, Office document, or ZIP file up to 10 MB.', 400);
  }
  const header = bytes.subarray(0, 8);
  const valid =
    extension === '.pdf'
      ? header.subarray(0, 5).toString() === '%PDF-'
      : extension === '.png'
        ? header.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : ['.jpg', '.jpeg'].includes(extension)
          ? header[0] === 255 && header[1] === 216 && header[2] === 255
          : extension === '.txt'
            ? !bytes.includes(0) &&
              !/^\s*<(?:!doctype|html|script|svg)/i.test(bytes.subarray(0, 1024).toString())
            : header[0] === 80 && header[1] === 75 && header[2] === 3 && header[3] === 4;
  if (!valid) {
    throw new AppError('File contents do not match the selected file type.', 400);
  }
  return { name: name.replace(/[\\/\r\n\x00-\x1f]/g, '_').slice(-200), mimeType, extension };
}

function storageUrl(key: string): string {
  if (!config.BUNNY_ASSESSMENT_STORAGE_ZONE || !config.BUNNY_ASSESSMENT_STORAGE_PASSWORD) {
    throw new AppError(
      'Private assignment file storage is not configured. Please contact your instructor.',
      503
    );
  }
  if (!/^assessments\/[a-f0-9-]+\/[a-f0-9-]+\.[a-z0-9]+$/i.test(key)) {
    throw new AppError('Invalid file storage key.', 400);
  }
  const region = config.BUNNY_ASSESSMENT_STORAGE_REGION ?? 'sg';
  const host = region === 'de' ? 'storage.bunnycdn.com' : `${region}.storage.bunnycdn.com`;
  return `https://${host}/${encodeURIComponent(config.BUNNY_ASSESSMENT_STORAGE_ZONE)}/${key}`;
}

export async function uploadFile(req: Request) {
  const { userId, lesson } = await studentLesson(req, String(req.params.lessonId));
  const assignment = lesson.assignment as AssignmentConfig | null;
  if (!assignment || !(assignment.submissionTypes ?? ['FILE']).includes('FILE')) {
    throw new AppError('File submissions are not enabled for this lesson.', 400);
  }
  if (assignment.dueAt && new Date() > new Date(assignment.dueAt) && !assignment.allowLate) {
    throw new AppError('The assignment deadline has passed.', 409);
  }
  if (!req.file) {
    throw new AppError('Select a file to upload.', 400);
  }
  const metadata = validateFile(req.file.originalname, req.file.buffer);
  // Screenshots and photos are scaled down and re-compressed in their own format.
  const kind = detectImageKind(req.file.buffer);
  const bytes = kind ? (await optimizeImage(req.file.buffer, kind)).buffer : req.file.buffer;
  const storageKey = `assessments/${lesson.id}/${randomUUID()}${metadata.extension}`;
  // The storage URL and access key never appear in client responses. Downloads use the authenticated proxy.
  const response = await fetch(storageUrl(storageKey), {
    method: 'PUT',
    headers: {
      AccessKey: config.BUNNY_ASSESSMENT_STORAGE_PASSWORD,
      'Content-Type': metadata.mimeType,
    },
    body: new Uint8Array(bytes),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new AppError('File storage is temporarily unavailable. Please retry.', 502);
  }
  const file = await db().assignmentFile.create({
    data: {
      userId,
      lessonId: lesson.id,
      name: metadata.name,
      mimeType: metadata.mimeType,
      size: bytes.length,
      storageKey,
    },
  });
  return { id: file.id, name: file.name, mimeType: file.mimeType, size: file.size };
}

export async function downloadFile(req: Request, res: Response) {
  const userId = await identity(req);
  const file = await db().assignmentFile.findUnique({ where: { id: String(req.params.fileId) } });
  if (!file) {
    throw new AppError('File not found.', 404);
  }
  if (file.userId === userId) {
    await studentLesson(req, file.lessonId);
  } else {
    const lesson = await db().lesson.findUnique({
      where: { id: file.lessonId },
      include: { module: true },
    });
    if (!lesson) {
      throw new AppError('Lesson not found.', 404);
    }
    await assertCourseEditor(req, lesson.module.courseId);
  }
  const response = await fetch(storageUrl(file.storageKey), {
    headers: { AccessKey: config.BUNNY_ASSESSMENT_STORAGE_PASSWORD },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new AppError('The file is currently unavailable.', 502);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  res.setHeader('Content-Type', file.mimeType);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="download${extname(file.name)}"; filename*=UTF-8''${encodeURIComponent(file.name)}`
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(bytes);
}
