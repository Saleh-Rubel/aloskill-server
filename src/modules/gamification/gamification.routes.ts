/* eslint-disable @typescript-eslint/explicit-function-return-type */
import express, { type Request } from 'express';
import { requireAdmin, requireAuth } from '../../middleware/auth.js';
import { generalLimiter } from '../../middleware/security.js';
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import rateLimit from 'express-rate-limit';
import { gamificationService as s } from './gamification.service.js';
import { promoGameService as g } from './promoGame.service.js';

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
// Homepage "Play & win" quiz. Claims are also limited per IP on top of one play per account.
const playLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false });
router.get('/play', ok('Game retrieved', g.publicGame));
router.get('/play/me', requireAuth, ok('Your play retrieved', g.myPlay));
router.post('/play', playLimiter, requireAuth, ok('Prize unlocked', g.play));
router.get('/instructors/:instructorId', ok('Instructor tier retrieved', s.publicInstructorTier));

router.use('/admin', requireAdmin);
router.get('/admin/overview', ok('Overview retrieved', s.adminOverview));
router.get('/admin/settings', ok('Settings retrieved', s.adminSettings));
router.patch('/admin/settings', ok('Settings updated', s.adminUpdateSettings));
router.post('/admin/points', ok('Points adjusted', s.adminAdjustPoints));
router.get('/admin/tiers', ok('Instructor tiers retrieved', s.adminTiers));
router.patch('/admin/tiers/:instructorId', ok('Instructor tier updated', s.adminSetTier));
router.get('/admin/play', ok('Game retrieved', g.adminGame));
router.put('/admin/play', ok('Game updated', g.adminUpdateGame));
router.post('/admin/play/new-round', ok('New round started', g.adminNewRound));
router.post('/admin/tiers/recompute', ok('Instructor tiers recomputed', s.adminRecompute));

export const GamificationRoutes = router;
