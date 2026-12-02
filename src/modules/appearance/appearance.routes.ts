import express from 'express';
import { requireAdmin } from '../../middleware/auth.js';
import { generalLimiter } from '../../middleware/security.js';
import { appearanceController } from './appearance.controller.js';

const router = express.Router({ caseSensitive: true });

// Public: every page needs the theme to render.
router.get('/', appearanceController.getAppearance);
// Admin only.
router.get('/options', generalLimiter, requireAdmin, appearanceController.getOptions);
router.put('/', generalLimiter, requireAdmin, appearanceController.updateAppearance);

export const AppearanceRoutes = router;
