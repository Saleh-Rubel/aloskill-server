import assert from 'node:assert/strict';
import test from 'node:test';
import { applyBundles, BundleRuleError, bundleKey } from './bundle.logic.js';

const c1 = bundleKey('course', 'c1');
const c2 = bundleKey('course', 'c2');
const b1 = bundleKey('ebook', 'b1');

void test('splits the bundle price across its lines in proportion to their prices', () => {
  const r = applyBundles(
    [
      { key: c1, amount: 100000n },
      { key: c2, amount: 50000n },
      { key: null, amount: 20000n },
    ],
    [{ id: 'x', title: 'Starter', price: 90000n, keys: [c1, c2] }]
  );
  assert.deepEqual(r.amounts, [60000n, 30000n, 20000n]);
  assert.deepEqual(r.bundleIds, ['x', 'x', null]);
  assert.equal(r.bundles[0].savings, 60000n);
});

void test('the shares always add up to the bundle price exactly', () => {
  const r = applyBundles(
    [
      { key: c1, amount: 33333n },
      { key: c2, amount: 33333n },
      { key: b1, amount: 33334n },
    ],
    [{ id: 'x', title: 'Trio', price: 10001n, keys: [c1, c2, b1] }]
  );
  assert.equal(r.amounts.reduce((a, b) => a + b, 0n), 10001n);
});

void test('buyer pays the normal total when it is lower than the bundle price', () => {
  const r = applyBundles(
    [
      { key: c1, amount: 1000n },
      { key: c2, amount: 1000n },
    ],
    [{ id: 'x', title: 'Pair', price: 5000n, keys: [c1, c2] }]
  );
  assert.deepEqual(r.amounts, [1000n, 1000n]);
  assert.equal(r.bundles[0].savings, 0n);
});

void test('rejects a bundle with a missing item', () => {
  assert.throws(
    () => applyBundles([{ key: c1, amount: 1000n }], [{ id: 'x', title: 'Pair', price: 500n, keys: [c1, c2] }]),
    (e: unknown) => e instanceof BundleRuleError && e.statusCode === 409
  );
});

void test('rejects two bundles that share an item', () => {
  assert.throws(
    () =>
      applyBundles(
        [
          { key: c1, amount: 1000n },
          { key: c2, amount: 1000n },
          { key: b1, amount: 1000n },
        ],
        [
          { id: 'x', title: 'A', price: 1500n, keys: [c1, c2] },
          { id: 'y', title: 'B', price: 1500n, keys: [c2, b1] },
        ]
      ),
    BundleRuleError
  );
});

void test('handles free lines without dividing by zero', () => {
  const r = applyBundles(
    [
      { key: c1, amount: 0n },
      { key: c2, amount: 0n },
    ],
    [{ id: 'x', title: 'Free', price: 100n, keys: [c1, c2] }]
  );
  assert.deepEqual(r.amounts, [0n, 0n]);
});
