/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import type { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { executeDbOperation } from '../../config/database.js';
import ResponseHandler from '../../utils/response.js';
import { logger } from '../../utils/logger.js';

/**
 * Video-player security events (DevTools opened, right-click, screen-capture
 * shortcuts, ...). Sent fire-and-forget by the watch-video page and stored in
 * the audit log so admins can spot accounts that try to rip paid content.
 */

// A player can emit bursts of events; cap per client so the audit log can't be flooded.
export const securityEventLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, message: 'Too many security events.' },
});

export const SecurityEventSchema = z.object({
  body: z.object({
    courseId: z.uuid(),
    lessonId: z.uuid().optional(),
    action: z
      .string()
      .trim()
      .min(1)
      .max(50)
      .regex(/^[a-zA-Z0-9_:-]+$/),
    timestamp: z.iso.datetime().optional(),
    // Ignored: identity always comes from the access token, never the body.
    userId: z.unknown().optional(),
    userAgent: z.string().max(512).optional(),
  }),
});

type SecurityEventBody = z.infer<typeof SecurityEventSchema>['body'];

export const recordSecurityEvent = async (req: Request, res: Response) => {
  const authUser = req.user as { id?: string } | undefined;
  const body = req.body as SecurityEventBody;

  if (authUser?.id) {
    try {
      await executeDbOperation(
        prisma =>
          prisma.auditLog.create({
            data: {
              userId: authUser.id as string,
              action: `VIDEO_SECURITY_${body.action.toUpperCase()}`,
              entityType: 'COURSE',
              entityId: body.courseId,
              changesAfter: {
                lessonId: body.lessonId ?? null,
                clientTimestamp: body.timestamp ?? null,
              },
              ipAddress: req.ip,
              userAgent: req.get('user-agent') ?? body.userAgent,
            },
          }),
        'Record video security event'
      );
    } catch (error) {
      // Logging must never break playback; record the failure and move on.
      logger.warn('Failed to record video security event', { error });
    }
  }

  ResponseHandler.accepted(res, 'Security event recorded');
};
