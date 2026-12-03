/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { z } from 'zod';
import { COUPON_CODE_PATTERN } from './coupon.logic.js';

const code = z
  .string()
  .trim()
  .transform(v => v.toUpperCase())
  .refine(v => COUPON_CODE_PATTERN.test(v), 'Use 3-40 letters, numbers, dashes or underscores.');
const amount = z.coerce.number().finite().positive().max(10_000_000).multipleOf(0.01);
const optionalAmount = z.union([amount, z.null()]).optional();
const optionalDate = z.union([z.coerce.date(), z.null()]).optional();

const base = z.object({
  code,
  description: z.string().trim().max(200).nullable().optional(),
  discountType: z.enum(['PERCENT', 'FIXED']),
  discountValue: amount,
  maxDiscount: optionalAmount,
  minOrderAmount: optionalAmount,
  scope: z.enum(['ALL', 'COURSES', 'BOOKS', 'PRODUCTS']).default('ALL'),
  startsAt: optionalDate,
  endsAt: optionalDate,
  usageLimit: z.union([z.coerce.number().int().min(1).max(1_000_000), z.null()]).optional(),
  perUserLimit: z.coerce.number().int().min(1).max(100).default(1),
  isActive: z.boolean().default(true),
});

const rules = <T extends z.ZodType<Partial<z.infer<typeof base>>>>(schema: T) =>
  schema
    .refine(v => v.discountType !== 'PERCENT' || v.discountValue === undefined || v.discountValue <= 100, {
      path: ['discountValue'],
      message: 'A percentage must be between 1 and 100.',
    })
    .refine(v => v.discountType !== 'FIXED' || v.maxDiscount === null || v.maxDiscount === undefined, {
      path: ['maxDiscount'],
      message: 'A maximum discount only applies to percentage coupons.',
    })
    .refine(v => !v.startsAt || !v.endsAt || v.startsAt < v.endsAt, {
      path: ['endsAt'],
      message: 'The end date must be after the start date.',
    });

export const CreateCouponSchema = rules(base.strict());
export const UpdateCouponSchema = rules(base.partial().strict());
export type CreateCouponInput = z.infer<typeof CreateCouponSchema>;

export const ListCouponsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['all', 'active', 'scheduled', 'expired', 'disabled']).default('all'),
  search: z.string().trim().max(60).optional(),
});

export const ValidateCouponSchema = z.object({ code: z.string().trim().min(1).max(40) });
