import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { orderService } from './order.service.js';
import { courierSettingsService } from './courier.settings.js';

const createPayment = catchAsync(async (req, res): Promise<void> => {
  const result = await orderService.createPayment(req);
  ResponseHandler.ok(res, 'Payment Created Successfully!', result);
});

const validateIPN = catchAsync(async (req, res): Promise<void> => {
  const result = await orderService.validateIPN(req);
  ResponseHandler.ok(res, 'IPN Validated Successfully!', result);
});

const createOrderWithUDDOKTAPAY = catchAsync(async (req, res): Promise<void> => {
  const result = await orderService.createOrderWithUDDOKTAPAY(req);
  ResponseHandler.ok(res, 'Order Created Successfully!', result);
});

const verifyPayment = catchAsync(async (req, res): Promise<void> => {
  const result = await orderService.verifyPayment(req);
  ResponseHandler.ok(res, 'Payment Verified Successfully!', result);
});

const createOrderWithEPS = catchAsync(async (req, res): Promise<void> => {
  const result = await orderService.createOrderWithEPS(req);
  ResponseHandler.ok(res, 'Order Created Successfully!', result);
});

const getCheckoutQuote = catchAsync(async (req, res): Promise<void> => {
  ResponseHandler.ok(res, 'Checkout total calculated.', await orderService.getCheckoutQuote(req));
});

const verifyEPSPayment = catchAsync(async (req, res): Promise<void> => {
  const result = await orderService.verifyEPSPayment(req);
  ResponseHandler.ok(res, 'EPS payment status retrieved successfully.', result);
});

const getMyOrders = catchAsync(async (req, res): Promise<void> => {
  const result = await orderService.getMyOrders(req);
  ResponseHandler.ok(res, 'Orders retrieved successfully!', result);
});

const getMyOrderById = catchAsync(async (req, res): Promise<void> => {
  const result = await orderService.getMyOrderById(req);
  ResponseHandler.ok(res, 'Order retrieved successfully!', result);
});

const refreshMyOrderTracking = catchAsync(async (req, res): Promise<void> => {
  const result = await orderService.refreshMyOrderTracking(req);
  ResponseHandler.ok(res, 'Courier tracking refreshed successfully!', result);
});

const getShippingQuote = catchAsync(async (req, res): Promise<void> => {
  const result = await orderService.getShippingQuote(req);
  ResponseHandler.ok(res, 'Shipping quote calculated successfully!', result);
});

const retrySteadfastConsignment = catchAsync(async (req, res): Promise<void> => {
  const result = await orderService.retrySteadfastConsignment(req);
  ResponseHandler.ok(res, 'Steadfast submission processed.', result);
});

const listAdminOrders = catchAsync(async (req, res): Promise<void> => {
  res.set('Cache-Control', 'no-store');
  ResponseHandler.ok(res, 'Orders retrieved', await orderService.listAdminOrders(req));
});
const getAdminOrder = catchAsync(async (req, res): Promise<void> => {
  res.set('Cache-Control', 'no-store');
  ResponseHandler.ok(res, 'Order retrieved', await orderService.getAdminOrder(req));
});
const adminRefreshOrderTracking = catchAsync(async (req, res): Promise<void> => {
  ResponseHandler.ok(res, 'Tracking refreshed', await orderService.adminRefreshOrderTracking(req));
});
const adminSendToCourier = catchAsync(async (req, res): Promise<void> => {
  ResponseHandler.ok(res, 'Courier request processed', await orderService.adminSendToCourier(req));
});
const adminUpdateOrderStatus = catchAsync(async (req, res): Promise<void> => {
  ResponseHandler.ok(res, 'Order status updated', await orderService.adminUpdateOrderStatus(req));
});
const listAvailableCouriers = catchAsync(async (_req, res): Promise<void> => {
  res.set('Cache-Control', 'no-store');
  ResponseHandler.ok(res, 'Couriers retrieved', await courierSettingsService.listAvailable());
});
const adminListCouriers = catchAsync(async (req, res): Promise<void> => {
  res.set('Cache-Control', 'no-store');
  ResponseHandler.ok(res, 'Couriers retrieved', await courierSettingsService.adminList(req));
});
const adminUpdateCourier = catchAsync(async (req, res): Promise<void> => {
  ResponseHandler.ok(res, 'Courier updated', await courierSettingsService.adminUpdate(req));
});
export const orderController = {
  listAvailableCouriers,
  adminListCouriers,
  adminUpdateCourier,
  listAdminOrders,
  getAdminOrder,
  adminRefreshOrderTracking,
  adminSendToCourier,
  adminUpdateOrderStatus,
  getCheckoutQuote,
  createPayment,
  validateIPN,
  createOrderWithUDDOKTAPAY,
  createOrderWithEPS,
  verifyEPSPayment,
  verifyPayment,
  getMyOrders,
  getMyOrderById,
  refreshMyOrderTracking,
  getShippingQuote,
  retrySteadfastConsignment,
};
