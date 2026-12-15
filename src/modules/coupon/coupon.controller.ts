/* eslint-disable @typescript-eslint/explicit-function-return-type */
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { couponService } from './coupon.service.js';

type Mode = 'admin' | 'instructor' | 'seller';

const forMode = (mode: Mode) => ({
  list: catchAsync(async (req, res): Promise<void> => {
    res.set('Cache-Control', 'no-store');
    ResponseHandler.ok(res, 'Coupons retrieved', await couponService.listCoupons(req, mode));
  }),
  create: catchAsync(async (req, res): Promise<void> => {
    ResponseHandler.created(res, 'Coupon created', await couponService.createCoupon(req, mode));
  }),
  update: catchAsync(async (req, res): Promise<void> => {
    ResponseHandler.ok(res, 'Coupon updated', await couponService.updateCoupon(req, mode));
  }),
  remove: catchAsync(async (req, res): Promise<void> => {
    ResponseHandler.ok(res, 'Coupon deleted', await couponService.deleteCoupon(req, mode));
  }),
});

export const couponController = {
  validate: catchAsync(async (req, res): Promise<void> => {
    res.set('Cache-Control', 'no-store');
    ResponseHandler.ok(res, 'Coupon is valid', await couponService.validateForUser(req));
  }),
  admin: forMode('admin'),
  instructor: forMode('instructor'),
  seller: forMode('seller'),
};
