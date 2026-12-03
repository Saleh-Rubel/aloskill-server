import { z } from 'zod';

export const AdminOrdersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z
    .enum([
      'ALL',
      'PENDING',
      'CONFIRMED',
      'PROCESSING',
      'SHIPPED',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
      'PAID',
      'FAILED',
      'CANCELLED',
      'REFUNDED',
    ])
    .default('ALL'),
  /** physical = has at least one physical item; digital = digital items only. */
  kind: z.enum(['all', 'physical', 'digital']).default('all'),
  /** needs_dispatch = paid physical order with no courier tracking code yet. */
  courier: z.enum(['all', 'needs_dispatch', 'failed', 'dispatched']).default('all'),
  search: z.string().trim().max(200).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

/**
 * Manual fulfilment steps only. Payment states (PAID, FAILED) are set by the
 * payment provider, and cancellations or refunds go through Financial →
 * Refunds so money and stock stay consistent.
 */
export const ADMIN_SETTABLE_STATUSES = ['PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;

export const AdminOrderStatusSchema = z.object({
  status: z.enum(ADMIN_SETTABLE_STATUSES),
  note: z.string().trim().max(300).optional(),
});
