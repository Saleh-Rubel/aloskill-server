import express from 'express';
import { requireAdmin } from '../../middleware/auth.js';
import { generalLimiter } from '../../middleware/security.js';
import { settingsController } from './settings.controller.js';

const router = express.Router({ caseSensitive: true });

// Public: the site name, SEO defaults, WhatsApp button and maintenance banner.
router.get('/public', settingsController.getPublicSettings);
// Admin only.
router.get('/admin', generalLimiter, requireAdmin, settingsController.getAdminSettings);
router.patch('/admin', generalLimiter, requireAdmin, settingsController.updateSettings);

export const SettingsRoutes = router;
