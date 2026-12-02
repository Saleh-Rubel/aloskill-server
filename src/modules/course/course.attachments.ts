import type { Request, Response } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { getDatabaseClient as db } from '../../config/database.js';
import { config } from '../../config/env.js';
import { AppError } from '../../middleware/errorHandler.js';
import { identity } from './video.service.js';

// Lesson uploads use this same storage region in createFileToBunny.
// Always send storage credentials to this fixed storage host, never to a saved URL.
export function attachmentStorageUrl(value: string): URL {
  const source = new URL(value);
  const pullZone = new URL(`https://${config.BUNNY_PULL_ZONE.replace(/^https?:\/\//, '').replace(/\/+$/, '')}`);
  const legacyStorage = /^(?:sg\.)?storage\.bunnycdn\.com$/.test(source.hostname);
  if (source.protocol !== 'https:' || source.username || source.password || source.port ||
    !(source.hostname === pullZone.hostname || source.hostname.endsWith('.b-cdn.net') || legacyStorage))
    throw new AppError('This attachment has an unsupported storage address. Please contact course support.', 422);
  let segments = source.pathname.split('/').filter(Boolean).map(part => decodeURIComponent(part));
  if (legacyStorage) {
    if (segments.shift() !== config.BUNNY_STORAGE_ZONE_USERNAME) throw new AppError('Attachment storage zone does not match this site.', 422);
  } else if (pullZone.pathname !== '/') {
    const prefix = pullZone.pathname.split('/').filter(Boolean).map(part => decodeURIComponent(part));
    if (prefix.every((part, index) => segments[index] === part)) segments = segments.slice(prefix.length);
  }
  if (!segments.length || segments.some(part => part === '.' || part === '..' || /[\\/\u0000-\u001f]/.test(part)))
    throw new AppError('The attachment storage path is invalid.', 422);
  return new URL(`https://sg.storage.bunnycdn.com/${encodeURIComponent(config.BUNNY_STORAGE_ZONE_USERNAME)}/${segments.map(part => encodeURIComponent(part)).join('/')}`);
}

export async function downloadCourseAttachment(req: Request, res: Response): Promise<void> {
  const userId = await identity(req);
  const { courseId, lessonId } = req.params;
  const index = req.query.file;
  if (typeof courseId !== 'string' || typeof lessonId !== 'string' || typeof index !== 'string' || !/^\d+$/.test(index) || !Number.isSafeInteger(Number(index)))
    throw new AppError('Invalid attachment request.', 400);
  const lesson = await db().lesson.findFirst({
    where: { id: lessonId, deletedAt: null, module: { deletedAt: null, course: {
      id: courseId, deletedAt: null, enrollments: { some: { userId, deletedAt: null, status: { in: ['ACTIVE', 'COMPLETED'] } } },
    } } },
    select: { files: { select: { name: true, url: true } } },
  });
  if (!lesson) throw new AppError('Lesson not found or you are not enrolled in this course.', 403);
  const file = lesson.files[Number(index)];
  if (!file) throw new AppError('Attachment not found.', 404);
  if (!config.BUNNY_STORAGE_ZONE_USERNAME || !config.BUNNY_STORAGE_ZONE_PASSWORD)
    throw new AppError('Lesson file storage credentials are missing on the backend.', 503);

  const url = attachmentStorageUrl(file.url);
  let upstream: globalThis.Response;
  try {
    upstream = await fetch(url, {
      headers: { AccessKey: config.BUNNY_STORAGE_ZONE_PASSWORD }, redirect: 'error', signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new AppError('The backend could not connect to lesson file storage. Please try again.', 502);
  }
  if (upstream.status === 404) throw new AppError('The uploaded file is missing from storage. Please ask the instructor to upload it again.', 404);
  if (upstream.status === 401 || upstream.status === 403) throw new AppError('Lesson file storage rejected the backend credentials. Please contact site support.', 502);
  if (!upstream.ok || !upstream.body) throw new AppError(`Lesson file storage returned HTTP ${upstream.status}. Please try again.`, 502);
  const name = file.name.replace(/[\\/:*?"<>|\r\n]/g, '_').trim() || 'attachment';
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    await pipeline(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]), res);
  } catch (error) {
    // Once streaming starts, Express cannot send a second JSON response.
    if (!res.headersSent) throw error;
    res.destroy();
  }
}
