import assert from 'node:assert/strict';
import test from 'node:test';
import { computeCouponDiscount } from '../coupon/coupon.logic.js';
import { applyBundles, productBundleKey } from '../bundle/bundle.logic.js';
import {
  changedFields,
  couponOwnerKey,
  detailsFromInput,
  normalizeBdMobile,
  productOwnerKey,
  readPendingChanges,
  SellerProductSchema,
  SellerSignupSchema,
  shopCanSell,
  shopDisplayName,
  shopSlugBase,
} from './seller.logic.js';

void test('Bangladeshi mobile numbers are normalised to 01XXXXXXXXX', () => {
  assert.equal(normalizeBdMobile('01712345678'), '01712345678');
  assert.equal(normalizeBdMobile('+8801712345678'), '01712345678');
  assert.equal(normalizeBdMobile('8801712 345-678'), '01712345678');
  assert.equal(normalizeBdMobile('01212345678'), null);
  assert.equal(normalizeBdMobile('1712345678'), null);
});

void test('seller sign-up accepts the short form and rejects extra fields', () => {
  const body = {
    contactName: 'Rahim Uddin',
    email: 'shop@example.com',
    password: 'Passw0rdX',
    phoneNumber: '+8801812345678',
    shopName: '',
    address: '20 Tipu Sultan Road, Wari',
    district: 'Dhaka',
  };
  const parsed = SellerSignupSchema.parse({ body }).body;
  assert.equal(parsed.phoneNumber, '01812345678');
  assert.equal(parsed.shopName, null);
  assert.throws(() => SellerSignupSchema.parse({ body: { ...body, role: 'ADMIN' } }));
  assert.throws(() => SellerSignupSchema.parse({ body: { ...body, password: 'short' } }));
  assert.throws(() => SellerSignupSchema.parse({ body: { ...body, contactName: '<b>x</b>' } }));
});

const form = {
  title: 'Geometry box',
  description: 'A complete geometry box.',
  category: 'Stationery',
  imageUrls: ['https://cdn.example.com/a.jpg'],
  price: 250,
  mrp: 300,
  weight: 300,
  status: 'DRAFT' as const,
};

void test('seller product form never accepts status, stock, owner or commission', () => {
  assert.ok(SellerProductSchema.parse(form));
  for (const extra of [{ stock: 5 }, { ownerId: 'x' }, { commissionRate: 0 }, { approvedPrice: 1 }]) {
    assert.throws(() => SellerProductSchema.parse({ ...form, ...extra }));
  }
  assert.throws(() => SellerProductSchema.parse({ ...form, status: 'APPROVED' }));
  assert.throws(() => SellerProductSchema.parse({ ...form, mrp: 200 }), /MRP/);
  assert.throws(() => SellerProductSchema.parse({ ...form, imageUrls: ['ftp://cdn.example.com/a.jpg'] }));
});

void test('a change request holds only the fields that differ from the live listing', () => {
  const live = {
    title: 'Geometry box',
    description: 'A complete geometry box.',
    category: 'Stationery',
    imageUrls: ['https://cdn.example.com/a.jpg'],
    approvedPrice: '250.00',
    mrp: '300.00',
    weight: 300,
    bookAuthor: null,
    bookPublisher: null,
    isbn: null,
  };
  const same = detailsFromInput(SellerProductSchema.parse(form));
  assert.deepEqual(changedFields(live, same), {});
  const next = detailsFromInput(SellerProductSchema.parse({ ...form, price: 280, title: 'Deluxe box' }));
  assert.deepEqual(changedFields(live, next), { title: 'Deluxe box', proposedPrice: '280.00' });
  assert.deepEqual(readPendingChanges({ title: 'x', status: 'APPROVED', ownerId: 'y' }), { title: 'x' });
  assert.deepEqual(readPendingChanges(null), {});
});

void test('owner keys keep sellers and instructors apart', () => {
  assert.equal(productOwnerKey({ sellerProfileId: 's1', owner: { instructorProfile: { id: 'i1' } } }), 'seller:s1');
  assert.equal(productOwnerKey({ sellerProfileId: null, owner: { instructorProfile: { id: 'i1' } } }), 'instructor:i1');
  assert.equal(productOwnerKey({ sellerProfileId: null, owner: { instructorProfile: null } }), null);
  assert.equal(couponOwnerKey({ instructorId: null, sellerId: 's1' }), 'seller:s1');
  assert.equal(couponOwnerKey({ instructorId: 'i1', sellerId: null }), 'instructor:i1');
  assert.equal(couponOwnerKey({ instructorId: null, sellerId: null }), null);
});

void test("a seller coupon discounts only that seller's products, even if ids collide", () => {
  const result = computeCouponDiscount(
    {
      code: 'PENCIL',
      discountType: 'PERCENT',
      discountValue: '10',
      maxDiscount: null,
      minOrderAmount: null,
      scope: 'PRODUCTS',
      ownerId: 'seller:abc',
    },
    [
      { kind: 'product', amount: 28000n, ownerId: 'seller:abc' },
      { kind: 'product', amount: 50000n, ownerId: 'seller:xyz' },
      { kind: 'product', amount: 10000n, ownerId: 'instructor:abc' },
    ]
  );
  assert.deepEqual(result.lineDiscounts, [2800n, 0n, 0n]);
});

void test('a product combo only applies with the exact quantities', () => {
  const rule = { id: 'c1', title: 'Kit', price: 42000n, keys: [productBundleKey('p1', 1), productBundleKey('p2', 2)] };
  const applied = applyBundles(
    [
      { key: productBundleKey('p1', 1), amount: 28000n },
      { key: productBundleKey('p2', 2), amount: 20000n },
    ],
    [rule]
  );
  assert.equal(applied.bundles[0].savings, 6000n);
  assert.equal(applied.amounts.reduce((a, b) => a + b, 0n), 42000n);
  assert.throws(() =>
    applyBundles(
      [
        { key: productBundleKey('p1', 1), amount: 28000n },
        { key: productBundleKey('p2', 1), amount: 10000n },
      ],
      [rule]
    )
  );
});

void test('shop state and names', () => {
  assert.equal(shopCanSell({ status: 'APPROVED', suspendedAt: null }), true);
  assert.equal(shopCanSell({ status: 'APPROVED', suspendedAt: new Date() }), false);
  assert.equal(shopCanSell({ status: 'PENDING', suspendedAt: null }), false);
  assert.equal(shopCanSell(null), false);
  assert.equal(shopDisplayName({ shopName: '  ', contactName: 'Rahim' }), 'Rahim');
  assert.equal(shopDisplayName({ shopName: 'Pencil Box', contactName: 'Rahim' }), 'Pencil Box');
  assert.equal(shopSlugBase('Pencil Box & Co.', 'seed'), 'pencil-box-co');
  assert.match(shopSlugBase('কলম ঘর', 'ab12cd34ef'), /^shop-ab12cd34/);
});
