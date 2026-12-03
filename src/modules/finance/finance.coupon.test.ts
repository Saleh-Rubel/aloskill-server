import assert from 'node:assert/strict';
import test from 'node:test';
import { applyCouponFunding, splitSale } from './finance.math.js';

// ৳1000 course, 20% commission, coupon ৳100.
const split = splitSale(100000n, '20', 'NONE', '0', true); // instructor 80000, platform 20000

void test('instructor-funded coupon comes out of instructor earning', () => {
  const r = applyCouponFunding(split, 10000n, 'INSTRUCTOR');
  assert.deepEqual(r, { instructorEarning: 70000n, platformRevenue: 20000n });
  assert.equal(r.instructorEarning + r.platformRevenue, 90000n);
});

void test('platform-funded coupon comes out of platform revenue', () => {
  const r = applyCouponFunding(split, 10000n, 'PLATFORM');
  assert.deepEqual(r, { instructorEarning: 80000n, platformRevenue: 10000n });
});

void test('instructor earning never goes negative; the rest falls to the platform', () => {
  const r = applyCouponFunding(split, 90000n, 'INSTRUCTOR');
  assert.deepEqual(r, { instructorEarning: 0n, platformRevenue: 10000n });
  assert.equal(r.instructorEarning + r.platformRevenue, 10000n);
});

void test('no coupon leaves the split unchanged', () => {
  assert.deepEqual(applyCouponFunding(split, 0n, 'PLATFORM'), {
    instructorEarning: split.instructorEarning,
    platformRevenue: split.platformRevenue,
  });
});
