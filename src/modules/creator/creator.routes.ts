/* eslint-disable @typescript-eslint/explicit-function-return-type */
import express, { type Request } from 'express';
import { optionalAuth, requireAuth } from '../../middleware/auth.js';
import { AppError } from '../../middleware/errorHandler.js';
import { generalLimiter } from '../../middleware/security.js';
import { validate } from '../../middleware/validation.js';
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { AddSpecialtySchema, PUBLIC_TABS, UpdateCreatorProfileSchema } from './creator.logic.js';
import { creatorService } from './creator.service.js';

const router = express.Router({ caseSensitive: true });
router.use(generalLimiter);

const handle = (message: string, work: (req: Request) => Promise<unknown>) =>
  catchAsync(async (req, res) => {
    ResponseHandler.ok(res, message, await work(req));
  });

// Public
router.get('/slug-available', optionalAuth, handle('Slug checked.', creatorService.slugAvailable));
router.get('/resolve', handle('Creator resolved.', creatorService.resolveCreator));
router.get('/sitemap', handle('Creator sitemap.', creatorService.sitemapEntries));
router.get('/state/:slug', handle('Creator page state.', creatorService.slugState));
router.get('/public/:slug', handle('Creator profile.', creatorService.getPublicProfile));
router.get(
  '/public/:slug/:tab',
  handle('Creator items.', req => {
    if (!(PUBLIC_TABS as readonly string[]).includes(String(req.params.tab))) {
      throw new AppError('Unknown tab.', 404);
    }
    return creatorService.getPublicTab(req);
  })
);

// The signed-in creator
router.get('/me', requireAuth, handle('Your creator profile.', creatorService.getMyCreatorProfile));
router.patch(
  '/me/profile',
  requireAuth,
  validate(UpdateCreatorProfileSchema),
  handle('Creator profile updated.', creatorService.updateMyCreatorProfile)
);
router.post(
  '/me/specialties',
  requireAuth,
  validate(AddSpecialtySchema),
  handle('Request sent for review.', creatorService.addMySpecialty)
);

export const CreatorRoutes = router;
