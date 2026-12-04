/* eslint-disable @typescript-eslint/explicit-function-return-type */
import express, { type Request } from 'express';
import { requireAdmin, requireAuth } from '../../middleware/auth.js';
import { generalLimiter } from '../../middleware/security.js';
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { gamificationService as s } from './gamification.service.js';

const ok = (message: string, run: (req: Request) => Promise<unknown>) =>
  catchAsync(async (req, res): Promise<void> => {
    res.set('Cache-Control', 'no-store');
    ResponseHandler.ok(res, message, await run(req));
  });

const router = express.Router({ caseSensitive: true });
router.use(generalLimiter);

router.get('/me', requireAuth, ok('Progress retrieved', s.me));
router.get('/leaderboard', requireAuth, ok('Leaderboard retrieved', s.leaderboard));
router.post('/redeem', requireAuth, ok('Reward coupon created', s.redeem));
router.delete('/rewards/:couponId', requireAuth, ok('Reward coupon returned', s.cancelReward));
router.get('/instructors/:instructorId', ok('Instructor tier retrieved', s.publicInstructorTier));

router.use('/admin', requireAdmin);
router.get('/admin/overview', ok('Overview retrieved', s.adminOverview));
router.get('/admin/settings', ok('Settings retrieved', s.adminSettings));
router.patch('/admin/settings', ok('Settings updated', s.adminUpdateSettings));
router.post('/admin/points', ok('Points adjusted', s.adminAdjustPoints));
router.get('/admin/tiers', ok('Instructor tiers retrieved', s.adminTiers));
router.patch('/admin/tiers/:instructorId', ok('Instructor tier updated', s.adminSetTier));
router.post('/admin/tiers/recompute', ok('Instructor tiers recomputed', s.adminRecompute));

export const GamificationRoutes = router;
