/* eslint-disable @typescript-eslint/explicit-function-return-type */
import express, { type Request } from 'express';
import rateLimit from 'express-rate-limit';
import { optionalAuth, requireAdmin } from '../../middleware/auth.js';
import { generalLimiter } from '../../middleware/security.js';
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { platformService as s } from './platform.service.js';

const ok = (message: string, run: (req: Request) => Promise<unknown>, cache?: string) =>
  catchAsync(async (req, res): Promise<void> => {
    res.set('Cache-Control', cache ?? 'no-store');
    ResponseHandler.ok(res, message, await run(req));
  });

const viewLimiter = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false });

const router = express.Router({ caseSensitive: true });

// Public.
router.post('/views', viewLimiter, optionalAuth, ok('View recorded', s.recordView));
router.get('/pages/:slug', generalLimiter, ok('Page retrieved', s.getPublishedPage, 'public, max-age=60'));

// Admin.
router.use('/admin', generalLimiter, requireAdmin);
router.get('/admin/broadcasts', ok('Broadcasts retrieved', s.listBroadcasts));
router.get('/admin/broadcasts/audiences', ok('Audience sizes retrieved', s.audienceSizes));
router.post('/admin/broadcasts', ok('Broadcast sent', s.sendBroadcast));
router.get('/admin/pages', ok('Pages retrieved', s.listPages));
router.put('/admin/pages/:slug', ok('Page saved', s.savePage));
router.delete('/admin/pages/:slug', ok('Page deleted', s.deletePage));
router.get('/admin/analytics', ok('Analytics retrieved', s.analytics));

export const PlatformRoutes = router;
