/**
 * Pure coupon math, kept free of database access so it can be unit tested.
 * Money is integer paisa (bigint), matching finance.math.
 */
import { allocateDiscount, scaled } from '../finance/finance.math.js';

/**
 * Raised for any reason a coupon cannot be applied. The service turns it into
 * an AppError so the API answers with the message (this file stays free of
 * env/config imports so it can be unit tested on its own).
 */
export class CouponRuleError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400
  ) {
    super(message);
    this.name = 'CouponRuleError';
  }
}

export type CouponLineKind = 'course' | 'book' | 'product';
export type CouponRule = {
  code: string;
  discountType: 'PERCENT' | 'FIXED';
  /** Decimal string: percent (e.g. "15") or BDT amount (e.g. "200.00"). */
  discountValue: string;
  maxDiscount: string | null;
  minOrderAmount: string | null;
  scope: 'ALL' | 'COURSES' | 'BOOKS' | 'PRODUCTS';
  /** Instructor coupons only discount that instructor's own items. */
  ownerId?: string | null;
};
export type CouponLine = { kind: CouponLineKind; amount: bigint; ownerId?: string | null };
export type CouponResult = {
  eligibleSubtotal: bigint;
  discount: bigint;
  /** Discount per input line, same order; sums to `discount`. */
  lineDiscounts: bigint[];
};

export const COUPON_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{2,39}$/;

export const normalizeCouponCode = (code: string): string => code.trim().toUpperCase();

const SCOPE_KIND: Record<CouponRule['scope'], CouponLineKind | null> = {
  ALL: null,
  COURSES: 'course',
  BOOKS: 'book',
  PRODUCTS: 'product',
};

const SCOPE_LABEL: Record<CouponRule['scope'], string> = {
  ALL: 'items',
  COURSES: 'courses',
  BOOKS: 'books',
  PRODUCTS: 'products',
};

/**
 * Works out the discount for a cart. Only lines in the coupon's scope count
 * towards the minimum and receive the discount; shipping is never discounted.
 * The discount is spread over eligible lines in proportion to their amounts so
 * the finance split per line stays exact.
 */
export function computeCouponDiscount(rule: CouponRule, lines: CouponLine[]): CouponResult {
  const kind = SCOPE_KIND[rule.scope];
  const owner = rule.ownerId ?? null;
  const eligibleIdx = lines.flatMap((line, i) =>
    (kind === null || line.kind === kind) && (owner === null || line.ownerId === owner) && line.amount > 0n ? [i] : []
  );
  const eligibleSubtotal = eligibleIdx.reduce((sum, i) => sum + lines[i].amount, 0n);
  if (eligibleSubtotal === 0n) {
    throw new CouponRuleError(
      owner === null
        ? `Coupon ${rule.code} only applies to ${SCOPE_LABEL[rule.scope]}, and none in your order are eligible.`
        : `Coupon ${rule.code} only applies to this instructor's ${SCOPE_LABEL[rule.scope]}, and none are in your order.`,
      400
    );
  }
  if (rule.minOrderAmount !== null && eligibleSubtotal < scaled(rule.minOrderAmount)) {
    throw new CouponRuleError(
      `Coupon ${rule.code} needs at least ৳${rule.minOrderAmount} of eligible ${SCOPE_LABEL[rule.scope]}.`,
      400
    );
  }

  let discount: bigint;
  if (rule.discountType === 'PERCENT') {
    const basisPoints = scaled(rule.discountValue); // "15" -> 1500 (15.00%)
    if (basisPoints <= 0n || basisPoints > 10000n) {
      throw new CouponRuleError('This coupon is misconfigured.', 409);
    }
    discount = (eligibleSubtotal * basisPoints) / 10000n; // round down in the buyer's disfavour by < 1 paisa
    if (rule.maxDiscount !== null) {
      const cap = scaled(rule.maxDiscount);
      if (discount > cap) {discount = cap;}
    }
  } else {
    discount = scaled(rule.discountValue);
  }
  if (discount > eligibleSubtotal) {discount = eligibleSubtotal;}
  if (discount <= 0n) {
    throw new CouponRuleError(`Coupon ${rule.code} gives no discount on this order.`, 400);
  }

  const eligibleAmounts = eligibleIdx.map(i => lines[i].amount);
  const nets = allocateDiscount(eligibleAmounts, eligibleSubtotal - discount);
  const lineDiscounts = lines.map(() => 0n);
  eligibleIdx.forEach((lineIndex, k) => {
    lineDiscounts[lineIndex] = eligibleAmounts[k] - nets[k];
  });
  return { eligibleSubtotal, discount, lineDiscounts };
}

export type CouponWindow = {
  isActive: boolean;
  deletedAt: Date | null;
  startsAt: Date | null;
  endsAt: Date | null;
  usageLimit: number | null;
  perUserLimit: number;
};

/** Throws a buyer-friendly error when the coupon cannot be used right now. */
export function assertCouponUsable(
  code: string,
  coupon: CouponWindow,
  usage: { total: number; byUser: number },
  now = new Date()
): void {
  if (!coupon.isActive || coupon.deletedAt) {
    throw new CouponRuleError(`Coupon ${code} is not active.`, 400);
  }
  if (coupon.startsAt && coupon.startsAt > now) {
    throw new CouponRuleError(`Coupon ${code} is not valid yet.`, 400);
  }
  if (coupon.endsAt && coupon.endsAt <= now) {
    throw new CouponRuleError(`Coupon ${code} has expired.`, 400);
  }
  if (coupon.usageLimit !== null && usage.total >= coupon.usageLimit) {
    throw new CouponRuleError(`Coupon ${code} has reached its usage limit.`, 400);
  }
  if (usage.byUser >= coupon.perUserLimit) {
    throw new CouponRuleError(`You have already used coupon ${code}.`, 400);
  }
}
