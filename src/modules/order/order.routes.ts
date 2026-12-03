import express from 'express';
import { requireAdmin, requireAuth, requireStudent } from '../../middleware/auth.js';
import { generalLimiter } from '../../middleware/security.js';
import { validate } from '../../middleware/validation.js';
import { orderController } from './order.controller.js';
import {
  CreateOrderWithEPS,
  CreateOrderWithUDDOKTAPAY,
  VerifyEPSPayment,
} from './order.validation.js';

const router = express.Router({ caseSensitive: true });

router.use(generalLimiter);

// SSLCommerz Payment Routes
router.post('/create-payment', requireStudent, orderController.createPayment);

router.post('/validate-ipn', orderController.validateIPN);
// SSLCommerz Payment Routes

// UDDOKTAPAY Payment Routes
router.post(
  '/create-order-with-UDDOKTAPAY',
  requireAuth,
  validate(CreateOrderWithUDDOKTAPAY),
  orderController.createOrderWithUDDOKTAPAY
);

router.get('/verify-payment', orderController.verifyPayment);

router.post('/uddoktapay-webhook', orderController.verifyPayment);
// UDDOKTAPAY Payment Routes

// EPS Payment Routes

router.post('/checkout-quote', requireAuth, validate(CreateOrderWithEPS), orderController.getCheckoutQuote);
// The checkout decides whether a payment provider is needed; retain the old URL as an alias.
router.post('/checkout', requireAuth, validate(CreateOrderWithEPS), orderController.createOrderWithEPS);

router.post(
  '/create-order-with-EPS',
  requireAuth,
  validate(CreateOrderWithEPS),
  orderController.createOrderWithEPS
);

router.post(
  '/eps/verify',
  requireAuth,
  validate(VerifyEPSPayment),
  orderController.verifyEPSPayment
);

router.post(
  '/admin/:orderId/create-steadfast',
  requireAdmin,
  orderController.retrySteadfastConsignment
);

// Admin order management
router.get('/admin/couriers', requireAdmin, orderController.adminListCouriers);
router.patch('/admin/couriers/:courier', requireAdmin, orderController.adminUpdateCourier);
router.get('/couriers', orderController.listAvailableCouriers);
router.get('/admin/orders', requireAdmin, orderController.listAdminOrders);
router.get('/admin/orders/:orderId', requireAdmin, orderController.getAdminOrder);
router.post('/admin/orders/:orderId/send-to-courier', requireAdmin, orderController.adminSendToCourier);
router.post('/admin/orders/:orderId/refresh-tracking', requireAdmin, orderController.adminRefreshOrderTracking);
router.patch('/admin/orders/:orderId/status', requireAdmin, orderController.adminUpdateOrderStatus);

router.get('/my-orders', requireAuth, orderController.getMyOrders);

router.get('/shipping-quote', requireAuth, orderController.getShippingQuote);

router.get('/my-orders/:orderId', requireAuth, orderController.getMyOrderById);

router.post(
  '/my-orders/:orderId/refresh-tracking',
  requireAuth,
  orderController.refreshMyOrderTracking
);

export const OrderRoutes = router;
