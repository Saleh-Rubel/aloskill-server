import assert from 'node:assert/strict';
import test from 'node:test';
import { assertCouponUsable, computeCouponDiscount, type CouponRule } from './coupon.logic.js';

const rule = (over: Partial<CouponRule> = {}): CouponRule => ({
  code: 'SAVE',
  discountType: 'PERCENT',
  discountValue: '10',
  maxDiscount: null,
  minOrderAmount: null,
  scope: 'ALL',
  ...over,
});
const lines = [
  { kind: 'course' as const, amount: 100000n }, // ৳1000
  { kind: 'book' as const, amount: 50000n }, // ৳500
  { kind: 'product' as const, amount: 25000n }, // ৳250
];

void test('percent coupon on all items discounts the whole subtotal and splits it exactly', () => {
  const r = computeCouponDiscount(rule(), lines);
  assert.equal(r.discount, 17500n);
  assert.deepEqual(r.lineDiscounts, [10000n, 5000n, 2500n]);
  assert.equal(r.lineDiscounts.reduce((a, b) => a + b, 0n), r.discount);
});

void test('scope limits eligible lines and the minimum checks only eligible items', () => {
  const r = computeCouponDiscount(rule({ scope: 'BOOKS' }), lines);
  assert.equal(r.eligibleSubtotal, 50000n);
  assert.deepEqual(r.lineDiscounts, [0n, 5000n, 0n]);
  assert.throws(() => computeCouponDiscount(rule({ scope: 'BOOKS', minOrderAmount: '600' }), lines), /at least/);
  assert.throws(() => computeCouponDiscount(rule({ scope: 'PRODUCTS' }), [lines[0]]), /none in your order/);
});

void test('percent coupons respect the cap and fixed coupons never exceed eligible items', () => {
  assert.equal(computeCouponDiscount(rule({ discountValue: '50', maxDiscount: '200' }), lines).discount, 20000n);
  assert.equal(computeCouponDiscount(rule({ discountType: 'FIXED', discountValue: '5000' }), lines).discount, 175000n);
  const fixed = computeCouponDiscount(rule({ discountType: 'FIXED', discountValue: '100', scope: 'COURSES' }), lines);
  assert.deepEqual(fixed.lineDiscounts, [10000n, 0n, 0n]);
});

void test('rounding never makes line discounts disagree with the total', () => {
  const odd = [
    { kind: 'course' as const, amount: 33333n },
    { kind: 'course' as const, amount: 33333n },
    { kind: 'course' as const, amount: 33334n },
  ];
  const r = computeCouponDiscount(rule({ discountType: 'FIXED', discountValue: '100' }), odd);
  assert.equal(r.lineDiscounts.reduce((a, b) => a + b, 0n), 10000n);
  assert.ok(r.lineDiscounts.every(d => d >= 0n));
});

void test('usability checks dates, active flag and limits', () => {
  const base = { isActive: true, deletedAt: null, startsAt: null, endsAt: null, usageLimit: 2, perUserLimit: 1 };
  const now = new Date('2026-12-04T00:00:00Z');
  assert.doesNotThrow(() => assertCouponUsable('X', base, { total: 1, byUser: 0 }, now));
  assert.throws(() => assertCouponUsable('X', { ...base, isActive: false }, { total: 0, byUser: 0 }, now), /not active/);
  assert.throws(() => assertCouponUsable('X', { ...base, endsAt: new Date('2026-12-03T00:00:00Z') }, { total: 0, byUser: 0 }, now), /expired/);
  assert.throws(() => assertCouponUsable('X', { ...base, startsAt: new Date('2026-12-05T00:00:00Z') }, { total: 0, byUser: 0 }, now), /not valid yet/);
  assert.throws(() => assertCouponUsable('X', base, { total: 2, byUser: 0 }, now), /usage limit/);
  assert.throws(() => assertCouponUsable('X', base, { total: 0, byUser: 1 }, now), /already used/);
});

void test("instructor coupons only discount that instructor's items", () => {
  const owned = [
    { kind: 'course' as const, amount: 100000n, ownerId: 'inst-a' },
    { kind: 'course' as const, amount: 100000n, ownerId: 'inst-b' },
  ];
  const r = computeCouponDiscount(rule({ ownerId: 'inst-a' }), owned);
  assert.deepEqual(r.lineDiscounts, [10000n, 0n]);
  assert.throws(() => computeCouponDiscount(rule({ ownerId: 'inst-c' }), owned), /this instructor/);
});
