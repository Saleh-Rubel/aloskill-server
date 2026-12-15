import express from 'express';
import { requireAdmin, requireAuth, requireInstructor } from '../../middleware/auth.js';
import { generalLimiter } from '../../middleware/security.js';
import { bundleController } from './bundle.controller.js';

const router = express.Router({ caseSensitive: true });
router.use(generalLimiter);

// Seller: combo offers of their own approved products (shop checked in the database).
router.get('/seller', requireAuth, bundleController.sellerListOwn);
router.get('/seller/items', requireAuth, bundleController.sellerEligibleItems);
router.post('/seller', requireAuth, bundleController.sellerCreate);
router.patch('/seller/:bundleId', requireAuth, bundleController.sellerUpdate);
router.delete('/seller/:bundleId', requireAuth, bundleController.sellerDelete);

// Instructor: own bundles of their own courses and e-books.
router.get('/instructor', requireInstructor, bundleController.listOwn);
router.get('/instructor/items', requireInstructor, bundleController.eligibleItems);
router.post('/instructor', requireInstructor, bundleController.createOwn);
router.patch('/instructor/:bundleId', requireInstructor, bundleController.updateOwn);
router.delete('/instructor/:bundleId', requireInstructor, bundleController.deleteOwn);

// Admin: every bundle, with the power to turn one off.
router.get('/admin', requireAdmin, bundleController.listAdmin);
router.patch('/admin/:bundleId', requireAdmin, bundleController.setAdminStatus);

// Buyers.
router.get('/checkout/:bundleId', requireAuth, bundleController.getForCheckout);
router.get('/', bundleController.listPublic);
router.get('/:slug', bundleController.getPublic);

export const BundleRoutes = router;
