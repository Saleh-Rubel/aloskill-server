/* eslint-disable @typescript-eslint/explicit-function-return-type */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { createHash } from 'node:crypto';
import type { Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import { calculateShippingCost, getDeliveryArea } from '../../services/shipping.service.js';
import { money, scaled } from '../finance/finance.math.js';
import type { EPSPayload } from './order.validation.js';
import { applyCoupon } from '../coupon/coupon.service.js';
import { applyBundles, BundleRuleError, bundleKey, productBundleKey } from '../bundle/bundle.logic.js';
import { ownerKey, productOwnerKey, sellableProductWhere } from '../seller/seller.logic.js';
import { loadBundleRules } from '../bundle/bundle.service.js';

type CheckoutInput = EPSPayload['body'];
export function effectiveCoursePrice(
  course: {
    originalPrice: unknown;
    discountPrice: unknown;
    isDiscountActive: boolean;
    discountEndDate?: Date | null;
  },
  now = new Date()
): string {
  const active =
    course.isDiscountActive &&
    course.discountPrice !== null &&
    course.discountPrice !== undefined &&
    Boolean(course.discountEndDate && new Date(course.discountEndDate) > now);
  return money(scaled(String(active ? course.discountPrice : course.originalPrice)));
}

export function checkoutFingerprint(data: CheckoutInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        courses: data.orderSummary.items.courses.map(c => c.id).sort(),
        books: data.orderSummary.quantities.books
          .map(b => `${b.bookId}:${b.format}:${b.quantity}`)
          .sort(),
        products: (data.orderSummary.quantities.products ?? [])
          .map(p => `${p.productId}:${p.quantity}`)
          .sort(),
        paymentMethod: data.paymentMethod,
        coupon: data.couponCode ?? null,
        bundles: [...(data.bundleIds ?? [])].sort(),
        courier: data.courier ?? null,
        shipping: data.shippingDetails,
        expectedTotal: data.expectedTotal,
      })
    )
    .digest('hex');
}

export async function buildCheckoutQuote(
  tx: Prisma.TransactionClient,
  data: CheckoutInput,
  userId: string,
  { lockCoupon = false }: { lockCoupon?: boolean } = {}
) {
  const ids = data.orderSummary.items.courses.map(c => c.id);
  const bookIds = data.orderSummary.items.books.map(b => b.id);
  const quantities = data.orderSummary.quantities.books;
  const productIds = (data.orderSummary.items.products ?? []).map(p => p.id);
  const productQuantities = data.orderSummary.quantities.products ?? [];
  if (
    new Set(productIds).size !== productIds.length ||
    new Set(productQuantities.map(p => p.productId)).size !== productQuantities.length ||
    productIds.length !== productQuantities.length ||
    productQuantities.some(p => !productIds.includes(p.productId))
  ) {
    throw new AppError('Product selections and quantities do not match. Refresh your cart.', 400);
  }
  if (!ids.length && !bookIds.length && !productIds.length) {
    throw new AppError('Your checkout is empty. Add a product before placing an order.', 400);
  }
  if (
    ids.length + quantities.length + productQuantities.length > 100 ||
    new Set(ids).size !== ids.length ||
    new Set(bookIds).size !== bookIds.length ||
    new Set(quantities.map(b => `${b.bookId}:${b.format}`)).size !== quantities.length
  ) {
    throw new AppError(
      'The checkout contains duplicate or too many items. Refresh your cart.',
      400
    );
  }
  if (
    bookIds.some(id => !quantities.some(b => b.bookId === id)) ||
    quantities.some(b => !bookIds.includes(b.bookId))
  ) {
    throw new AppError('Book selections and quantities do not match. Refresh your cart.', 400);
  }
  const products = await tx.product.findMany({
    where: { AND: [{ id: { in: productIds } }, sellableProductWhere()] },
    select: {
      id: true,
      title: true,
      approvedPrice: true,
      weight: true,
      stock: true,
      ownerId: true,
      sellerProfileId: true,
      owner: { select: { instructorProfile: { select: { id: true } } } },
    },
  });
  if (products.length !== productIds.length) {
    throw new AppError('A selected product is no longer available.', 409);
  }
  if (products.some(p => p.ownerId === userId)) {
    throw new AppError('You cannot purchase your own product.', 403);
  }
  const [courses, books, enrolled] = await Promise.all([
    tx.course.findMany({
      where: { id: { in: ids }, deletedAt: null, status: 'PUBLISHED' },
      select: {
        id: true,
        title: true,
        originalPrice: true,
        discountPrice: true,
        discountEndDate: true,
        isDiscountActive: true,
        createdById: true,
      },
    }),
    tx.book.findMany({
      where: { id: { in: bookIds }, deletedAt: null, status: 'APPROVED' },
      select: {
        id: true,
        title: true,
        physicalRegularPrice: true,
        physicalSalePrice: true,
        digitalRegularPrice: true,
        digitalSalePrice: true,
        weight: true,
        stock: true,
        formats: true,
        owner: { select: { instructorProfile: { select: { id: true } } } },
      },
    }),
    tx.enrollment.findMany({
      where: {
        userId,
        courseId: { in: ids },
        status: { in: ['ACTIVE', 'COMPLETED'] },
        deletedAt: null,
      },
      select: { courseId: true },
    }),
  ]);
  if (enrolled.length) {
    throw new AppError(
      'You are already enrolled in a selected course. Remove it from checkout or open My Courses.',
      409
    );
  }
  if (courses.length !== ids.length || books.length !== bookIds.length) {
    throw new AppError('A selected product is no longer available. Refresh your cart.', 409);
  }
  let subtotal = 0n,
    totalWeight = 0;
  const items: {
    productId?: string;
    courseId?: string;
    bookId?: string;
    title: string;
    format: 'PHYSICAL' | 'DIGITAL';
    price: string;
    quantity: number;
    originalPrice?: string;
    discountAmount?: string;
    bundleId?: string;
  }[] = [];
  // Owner key of each line (same order as items): `instructor:<profile id>` or
  // `seller:<shop id>`. Limits instructor and seller coupons to their own items.
  const lineOwners: (string | null)[] = [];
  for (const entry of productQuantities) {
    const product = products.find(p => p.id === entry.productId)!;
    if (!Number.isInteger(entry.quantity) || entry.quantity < 1 || entry.quantity > 100) {
      throw new AppError('Choose a quantity between 1 and 100.', 400);
    }
    if (product.stock < entry.quantity) {
      throw new AppError(`${product.title} does not have enough stock.`, 409);
    }
    const line = scaled(String(product.approvedPrice)) * BigInt(entry.quantity);
    subtotal += line;
    totalWeight += (product.weight / 1000) * entry.quantity;
    lineOwners.push(productOwnerKey(product));
    items.push({
      productId: product.id,
      title: product.title,
      format: 'PHYSICAL',
      price: money(line),
      quantity: entry.quantity,
    });
  }
  for (const course of courses) {
    const price = effectiveCoursePrice(course);
    subtotal += scaled(price);
    lineOwners.push(ownerKey('instructor', course.createdById));
    items.push({
      courseId: course.id,
      title: course.title,
      format: 'DIGITAL',
      price,
      originalPrice: String(course.originalPrice),
      quantity: 1,
    });
  }
  for (const entry of quantities) {
    const book = books.find(b => b.id === entry.bookId)!;
    const physical = entry.format === 'PHYSICAL';
    if (!Number.isInteger(entry.quantity) || entry.quantity < 1 || entry.quantity > 100) {
      throw new AppError('Choose a quantity between 1 and 100.', 400);
    }
    if (!book.formats.includes(physical ? 'HARDCOVER' : 'E_BOOK')) {
      throw new AppError(`${book.title} is not available in the selected format.`, 409);
    }
    if (physical && book.stock < entry.quantity) {
      throw new AppError(`${book.title} does not have enough stock. Refresh your cart.`, 409);
    }
    const complimentary =
      !physical && quantities.some(b => b.bookId === book.id && b.format === 'PHYSICAL');
    const unit = complimentary
      ? 0
      : physical
        ? (book.physicalSalePrice ?? book.physicalRegularPrice)
        : (book.digitalSalePrice ?? book.digitalRegularPrice);
    if (unit === null) {
      throw new AppError(`${book.title} has no price for the selected format.`, 409);
    }
    const line = scaled(String(unit)) * BigInt(entry.quantity);
    subtotal += line;
    if (physical) {
      totalWeight += Number(book.weight) * entry.quantity;
    }
    lineOwners.push(ownerKey('instructor', book.owner?.instructorProfile?.id));
    items.push({
      bookId: book.id,
      title: book.title,
      format: physical ? 'PHYSICAL' : 'DIGITAL',
      price: money(line),
      quantity: entry.quantity,
    });
  }
  // Bundles: the lines a bundle covers are re-priced to their share of the
  // bundle price, before any coupon, so commission follows the bundle price.
  let bundles: { id: string; title: string; savings: number }[] = [];
  let bundleSavings = 0n;
  if (data.bundleIds?.length) {
    const rules = await loadBundleRules(tx, data.bundleIds);
    let applied;
    try {
      applied = applyBundles(
        items.map(item => ({
          key: item.courseId
            ? bundleKey('course', item.courseId)
            : item.bookId && item.format === 'DIGITAL' && item.quantity === 1
              ? bundleKey('ebook', item.bookId)
              : item.productId
                ? productBundleKey(item.productId, item.quantity)
                : null,
          amount: scaled(item.price),
        })),
        rules
      );
    } catch (error) {
      if (error instanceof BundleRuleError) {throw new AppError(error.message, error.statusCode);}
      throw error;
    }
    applied.amounts.forEach((amount, i) => {
      if (applied.bundleIds[i]) {
        items[i].price = money(amount);
        items[i].bundleId = applied.bundleIds[i]!;
      }
    });
    bundleSavings = applied.bundles.reduce((sum, b) => sum + b.savings, 0n);
    subtotal -= bundleSavings;
    bundles = applied.bundles.map(b => ({ id: b.id, title: b.title, savings: Number(money(b.savings)) }));
  }

  const hasPhysicalItems = items.some(i => i.format === 'PHYSICAL');
  const deliveryArea =
    hasPhysicalItems && data.shippingDetails
      ? getDeliveryArea({
          districtId: data.shippingDetails.district.id,
          upazilaId: data.shippingDetails.upazila.id,
        })
      : null;
  const shippingCost = deliveryArea ? calculateShippingCost(deliveryArea, totalWeight) : 0;

  // Coupon: discount only items in its scope, never shipping. The discount is
  // stored per line so the finance split per instructor stays exact.
  let discount = 0n;
  let coupon: { id: string; code: string; discount: number } | null = null;
  if (data.couponCode) {
    const applied = await applyCoupon(
      tx,
      data.couponCode,
      userId,
      items.map((item, i) => ({
        kind: item.courseId ? 'course' : item.bookId ? 'book' : 'product',
        amount: scaled(item.price),
        ownerId: lineOwners[i] ?? null,
      })),
      { lock: lockCoupon }
    );
    discount = applied.result.discount;
    applied.result.lineDiscounts.forEach((lineDiscount, i) => {
      items[i].discountAmount = money(lineDiscount);
    });
    coupon = { id: applied.id, code: applied.code, discount: Number(money(discount)) };
  }

  const total = subtotal - discount + scaled(String(shippingCost));
  return {
    items,
    subtotal: Number(money(subtotal)),
    discount: Number(money(discount)),
    coupon,
    bundles,
    bundleSavings: Number(money(bundleSavings)),
    shippingCost,
    total: Number(money(total)),
    totalWeight,
    hasPhysicalItems,
    needsShipping: hasPhysicalItems && !data.shippingDetails,
    paymentRequired: total > 0n,
    deliveryArea,
  };
}

export function assertCheckoutTotal(quote: { total: number }, expectedTotal?: number) {
  if (
    expectedTotal !== undefined &&
    scaled(quote.total.toFixed(2)) !== scaled(expectedTotal.toFixed(2))
  ) {
    throw new AppError(
      `The checkout total changed to ৳${quote.total.toFixed(2)}. Refresh the checkout total and confirm it before ordering.`,
      409
    );
  }
}
