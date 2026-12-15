import express from 'express';
import { requireAdmin, requireAuth, requireInstructor } from '../../middleware/auth.js';
import { generalLimiter } from '../../middleware/security.js';
import { couponController } from './coupon.controller.js';

const router = express.Router({ caseSensitive: true });
router.use(generalLimiter);

// Buyer: check a code from the cart. The exact discount comes from the checkout quote.
router.post('/validate', requireAuth, couponController.validate);

// Admin: platform coupons (paid by the platform) and an overview of all coupons.
router.get('/admin', requireAdmin, couponController.admin.list);
router.post('/admin', requireAdmin, couponController.admin.create);
router.patch('/admin/:couponId', requireAdmin, couponController.admin.update);
router.delete('/admin/:couponId', requireAdmin, couponController.admin.remove);

// Instructor: own coupons, valid only on their items and paid from their earnings.
router.get('/instructor', requireInstructor, couponController.instructor.list);
router.post('/instructor', requireInstructor, couponController.instructor.create);
router.patch('/instructor/:couponId', requireInstructor, couponController.instructor.update);
router.delete('/instructor/:couponId', requireInstructor, couponController.instructor.remove);

// Sellers: their own coupons, for their own products only (role and shop checked in the database)
router.get('/seller', requireAuth, couponController.seller.list);
router.post('/seller', requireAuth, couponController.seller.create);
router.patch('/seller/:couponId', requireAuth, couponController.seller.update);
router.delete('/seller/:couponId', requireAuth, couponController.seller.remove);

export const CouponRoutes = router;
