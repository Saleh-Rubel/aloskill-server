/* eslint-disable require-await */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { type Request } from 'express';
import { executeDbOperation } from '../../config/database.js';
import { OrderStatus, type Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import { money } from '../finance/finance.math.js';
import {
  assertCouponUsable,
  type CouponLine,
  type CouponResult,
  CouponRuleError,
  computeCouponDiscount,
  normalizeCouponCode,
} from './coupon.logic.js';
import {
  CreateCouponSchema,
  ListCouponsQuerySchema,
  UpdateCouponSchema,
  ValidateCouponSchema,
} from './coupon.validation.js';
import { couponOwnerKey, shopCanSell, shopDisplayName } from '../seller/seller.logic.js';

/** A seller coupon stops working while the seller's shop is not approved or is suspended. */
const assertSellerLive = async (tx: Prisma.TransactionClient, code: string, sellerId: string | null) => {
  if (!sellerId) {return;}
  const shop = await tx.sellerProfile.findUnique({ where: { id: sellerId }, select: { status: true, suspendedAt: true } });
  if (!shopCanSell(shop)) {throw new AppError(`Coupon ${code} is not available right now.`, 400);}
};

/** Orders in these states do not use up a coupon. */
const NOT_COUNTED: OrderStatus[] = [OrderStatus.FAILED, OrderStatus.CANCELLED];

const asAppError = (error: unknown): never => {
  if (error instanceof CouponRuleError) {throw new AppError(error.message, error.statusCode);}
  throw error;
};

export const couponUsage = async (tx: Prisma.TransactionClient, couponId: string, userId: string) =>
  usageFor(tx, couponId, userId);

const usageFor = async (tx: Prisma.TransactionClient, couponId: string, userId: string) => {
  const counted: Prisma.CouponRedemptionWhereInput = { couponId, order: { status: { notIn: NOT_COUNTED } } };
  const [total, byUser] = await Promise.all([
    tx.couponRedemption.count({ where: counted }),
    tx.couponRedemption.count({ where: { ...counted, userId } }),
  ]);
  return { total, byUser };
};

/** Orders that show a buyer has bought before (paid, in delivery, done or refunded). */
const PURCHASED: OrderStatus[] = Object.values(OrderStatus).filter(
  s => !([OrderStatus.PENDING, OrderStatus.FAILED, OrderStatus.CANCELLED] as OrderStatus[]).includes(s)
);

/** True when the user already has a purchase, for first-purchase-only coupons. */
export const hasEarlierPurchase = async (tx: Prisma.TransactionClient, userId: string) =>
  (await tx.order.count({ where: { userId, status: { in: PURCHASED } }, take: 1 })) > 0;

const assertFirstPurchase = async (
  tx: Prisma.TransactionClient,
  code: string,
  coupon: { firstPurchaseOnly: boolean },
  userId: string
) => {
  if (coupon.firstPurchaseOnly && (await hasEarlierPurchase(tx, userId))) {
    throw new AppError(`Coupon ${code} is only for your first purchase.`, 400);
  }
};

export type AppliedCoupon = { id: string; code: string; result: CouponResult };

/**
 * Finds the coupon, checks it can be used by this buyer and computes the
 * discount for the given lines. With `lock`, the coupon row is locked for the
 * rest of the transaction so two checkouts cannot both take the last use.
 */
export async function applyCoupon(
  tx: Prisma.TransactionClient,
  rawCode: string,
  userId: string,
  lines: CouponLine[],
  { lock = false }: { lock?: boolean } = {}
): Promise<AppliedCoupon> {
  const code = normalizeCouponCode(rawCode);
  if (lock) {
    await tx.$queryRaw`SELECT id FROM coupons WHERE code = ${code} FOR UPDATE`;
  }
  const coupon = await tx.coupon.findUnique({ where: { code } });
  // A points reward coupon belongs to one student; for anyone else it does not exist.
  if (!coupon || (coupon.ownerUserId && coupon.ownerUserId !== userId)) {
    throw new AppError(`Coupon ${code} does not exist.`, 400);
  }
  await assertSellerLive(tx, code, coupon.sellerId);
  await assertFirstPurchase(tx, code, coupon, userId);
  try {
    assertCouponUsable(code, coupon, await usageFor(tx, coupon.id, userId));
    const result = computeCouponDiscount(
      {
        code,
        discountType: coupon.discountType,
        discountValue: coupon.discountValue.toFixed(2),
        maxDiscount: coupon.maxDiscount?.toFixed(2) ?? null,
        minOrderAmount: coupon.minOrderAmount?.toFixed(2) ?? null,
        scope: coupon.scope,
        ownerId: couponOwnerKey(coupon),
      },
      lines
    );
    return { id: coupon.id, code, result };
  } catch (error) {
    return asAppError(error);
  }
}

const publicView = (c: {
  code: string;
  instructorId?: string | null;
  sellerId?: string | null;
  description: string | null;
  discountType: string;
  discountValue: Prisma.Decimal;
  maxDiscount: Prisma.Decimal | null;
  minOrderAmount: Prisma.Decimal | null;
  scope: string;
  endsAt: Date | null;
  firstPurchaseOnly?: boolean;
}) => ({
  code: c.code,
  description: c.description,
  discountType: c.discountType,
  discountValue: Number(c.discountValue),
  maxDiscount: c.maxDiscount === null ? null : Number(c.maxDiscount),
  minOrderAmount: c.minOrderAmount === null ? null : Number(c.minOrderAmount),
  scope: c.scope,
  endsAt: c.endsAt,
  instructorOnly: Boolean(c.instructorId),
  sellerOnly: Boolean(c.sellerId),
  firstPurchaseOnly: Boolean(c.firstPurchaseOnly),
});

/** Cart check: is this code usable by me right now? The exact amount comes from the checkout quote. */
const validateForUser = async (req: Request) => {
  const email = req.user?.email;
  if (!email) {throw new AppError('Please sign in to use a coupon.', 401);}
  const { code: raw } = ValidateCouponSchema.parse(req.body ?? {});
  const code = normalizeCouponCode(raw);
  return executeDbOperation(async prisma => {
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (!user) {throw new AppError('Please sign in to use a coupon.', 401);}
    const coupon = await prisma.coupon.findUnique({ where: { code } });
    if (!coupon || (coupon.ownerUserId && coupon.ownerUserId !== user.id)) {
      throw new AppError(`Coupon ${code} does not exist.`, 400);
    }
    await assertSellerLive(prisma, code, coupon.sellerId);
    await assertFirstPurchase(prisma, code, coupon, user.id);
    try {
      assertCouponUsable(code, coupon, await usageFor(prisma, coupon.id, user.id));
    } catch (error) {
      asAppError(error);
    }
    return publicView(coupon);
  }, 'Validate coupon');
};

// ─── Admin ───────────────────────────────────────────────────────────────

type Mode = 'admin' | 'instructor' | 'seller';
type Actor = { userId: string; instructorId: string | null; sellerId: string | null };

/**
 * Admins manage platform coupons and can see every coupon. Instructors and
 * sellers manage only their own coupons, which apply to their own items and
 * are paid for out of their earnings.
 */
const resolveActor = async (
  tx: Prisma.TransactionClient,
  email: string | undefined,
  mode: Mode
): Promise<Actor> => {
  if (!email) {throw new AppError('Please sign in.', 401);}
  const user = await tx.user.findUnique({
    where: { email, deletedAt: null, status: 'ACTIVE' },
    select: {
      id: true,
      assignedRole: { select: { role: true } },
      instructorProfile: { select: { id: true, status: true, deletedAt: true } },
      sellerProfile: { select: { id: true, status: true, suspendedAt: true } },
    },
  });
  const roles = user?.assignedRole.map(r => String(r.role)) ?? [];
  if (mode === 'admin') {
    if (!user || !roles.some(r => ['ADMIN', 'SUPERADMIN'].includes(r))) {
      throw new AppError('Admin access required.', 403);
    }
    return { userId: user.id, instructorId: null, sellerId: null };
  }
  if (mode === 'seller') {
    if (!user || !roles.includes('SELLER') || !shopCanSell(user.sellerProfile)) {
      throw new AppError('An approved seller shop is required to manage coupons.', 403);
    }
    return { userId: user.id, instructorId: null, sellerId: user.sellerProfile!.id };
  }
  const profile = user?.instructorProfile;
  if (!user || !roles.includes('INSTRUCTOR') || !profile || profile.deletedAt || profile.status !== 'APPROVED') {
    throw new AppError('An approved instructor account is required to manage coupons.', 403);
  }
  return { userId: user.id, instructorId: profile.id, sellerId: null };
};

/** Coupons this actor may see and change. */
const ownedWhere = (actor: Actor): Prisma.CouponWhereInput =>
  actor.instructorId
    ? { instructorId: actor.instructorId }
    : actor.sellerId
      ? { sellerId: actor.sellerId }
      : { ownerUserId: null };

const statusWhere = (status: string, now: Date): Prisma.CouponWhereInput => {
  if (status === 'disabled') {return { isActive: false };}
  if (status === 'expired') {return { isActive: true, endsAt: { lte: now } };}
  if (status === 'scheduled') {return { isActive: true, startsAt: { gt: now } };}
  if (status === 'active') {
    return {
      isActive: true,
      AND: [
        { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
        { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
      ],
    };
  }
  return {};
};

const adminView = async (tx: Prisma.TransactionClient, coupons: Awaited<ReturnType<typeof tx.coupon.findMany>>) => {
  const ids = coupons.map(c => c.id);
  const usage = ids.length
    ? await tx.couponRedemption.groupBy({
        by: ['couponId'],
        where: { couponId: { in: ids }, order: { status: { notIn: NOT_COUNTED } } },
        _count: { _all: true },
        _sum: { discountAmount: true },
      })
    : [];
  const ownerIds = [...new Set(coupons.flatMap(c => (c.instructorId ? [c.instructorId] : [])))];
  const sellerIds = [...new Set(coupons.flatMap(c => (c.sellerId ? [c.sellerId] : [])))];
  const owners = new Map(
    (ownerIds.length
      ? await tx.instructorProfile.findMany({ where: { id: { in: ownerIds } }, select: { id: true, displayName: true } })
      : []
    ).map(p => [p.id, p.displayName ?? 'Instructor'])
  );
  const shops = new Map(
    (sellerIds.length
      ? await tx.sellerProfile.findMany({
          where: { id: { in: sellerIds } },
          select: { id: true, shopName: true, contactName: true },
        })
      : []
    ).map(p => [p.id, shopDisplayName(p)])
  );
  const now = new Date();
  return coupons.map(c => {
    const u = usage.find(row => row.couponId === c.id);
    const state = !c.isActive
      ? 'DISABLED'
      : c.endsAt && c.endsAt <= now
        ? 'EXPIRED'
        : c.startsAt && c.startsAt > now
          ? 'SCHEDULED'
          : c.usageLimit !== null && (u?._count._all ?? 0) >= c.usageLimit
            ? 'USED_UP'
            : 'ACTIVE';
    return {
      ...publicView(c),
      id: c.id,
      instructorId: c.instructorId,
      sellerId: c.sellerId,
      owner: c.instructorId
        ? (owners.get(c.instructorId) ?? 'Instructor')
        : c.sellerId
          ? (shops.get(c.sellerId) ?? 'Seller')
          : 'Platform',
      startsAt: c.startsAt,
      usageLimit: c.usageLimit,
      perUserLimit: c.perUserLimit,
      isActive: c.isActive,
      createdAt: c.createdAt,
      state,
      usedCount: u?._count._all ?? 0,
      totalDiscount: Number(u?._sum.discountAmount ?? 0),
    };
  });
};

const listCoupons = (req: Request, mode: Mode) =>
  executeDbOperation(async prisma => {
    const actor = await resolveActor(prisma, req.user?.email, mode);
    const q = ListCouponsQuerySchema.parse(req.query);
    const where: Prisma.CouponWhereInput = {
      deletedAt: null,
      ...ownedWhere(actor),
      ...statusWhere(q.status, new Date()),
      ...(q.search ? { code: { contains: q.search.toUpperCase() } } : {}),
    };
    const [rows, total, totals] = await Promise.all([
      prisma.coupon.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.coupon.count({ where }),
      prisma.couponRedemption.aggregate({
        where: { order: { status: { notIn: NOT_COUNTED } }, coupon: ownedWhere(actor) },
        _count: { _all: true },
        _sum: { discountAmount: true },
      }),
    ]);
    const activeCount = await prisma.coupon.count({
      where: { deletedAt: null, ...ownedWhere(actor), ...statusWhere('active', new Date()) },
    });
    return {
      items: await adminView(prisma, rows),
      summary: {
        active: activeCount,
        redemptions: totals._count._all,
        totalDiscount: Number(totals._sum.discountAmount ?? 0),
      },
      pagination: { page: q.page, limit: q.limit, total, hasMore: q.page * q.limit < total },
    };
  }, 'Admin List Coupons');

const toData = (input: Partial<ReturnType<typeof CreateCouponSchema.parse>>) => ({
  ...input,
  ...(input.discountValue !== undefined ? { discountValue: money(BigInt(Math.round(input.discountValue * 100))) } : {}),
  ...(input.maxDiscount !== undefined
    ? { maxDiscount: input.maxDiscount === null ? null : money(BigInt(Math.round(input.maxDiscount * 100))) }
    : {}),
  ...(input.minOrderAmount !== undefined
    ? { minOrderAmount: input.minOrderAmount === null ? null : money(BigInt(Math.round(input.minOrderAmount * 100))) }
    : {}),
});

const createCoupon = (req: Request, mode: Mode) =>
  executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const actor = await resolveActor(tx, req.user?.email, mode);
        const admin = { id: actor.userId };
        const input = CreateCouponSchema.parse(req.body ?? {});
        const existing = await tx.coupon.findUnique({ where: { code: input.code }, select: { id: true } });
        if (existing) {throw new AppError(`A coupon with code ${input.code} already exists.`, 409);}
        const data = toData(input);
        const coupon = await tx.coupon.create({
          data: {
            ...data,
            code: input.code,
            discountType: input.discountType,
            discountValue: data.discountValue!,
            // A seller's coupon only covers products (their own, enforced at checkout).
            ...(actor.sellerId ? { scope: 'PRODUCTS' as const } : {}),
            instructorId: actor.instructorId,
            sellerId: actor.sellerId,
            createdById: actor.userId,
          },
        });
        await tx.auditLog.create({
          data: { userId: admin.id, action: 'COUPON_CREATED', entityType: 'COUPON', entityId: coupon.id, changesAfter: JSON.parse(JSON.stringify(coupon)) },
        });
        return (await adminView(tx, [coupon]))[0];
      }),
    'Admin Create Coupon'
  );

const updateCoupon = (req: Request, mode: Mode) =>
  executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const actor = await resolveActor(tx, req.user?.email, mode);
        const admin = { id: actor.userId };
        const id = String(req.params.couponId);
        const before = await tx.coupon.findFirst({ where: { id, deletedAt: null, ...ownedWhere(actor) } });
        if (!before) {throw new AppError('Coupon not found.', 404);}
        const input = UpdateCouponSchema.parse(req.body ?? {});
        const merged = {
          discountType: input.discountType ?? before.discountType,
          discountValue: input.discountValue ?? Number(before.discountValue),
          maxDiscount: input.maxDiscount === undefined ? before.maxDiscount : input.maxDiscount,
          startsAt: input.startsAt === undefined ? before.startsAt : input.startsAt,
          endsAt: input.endsAt === undefined ? before.endsAt : input.endsAt,
        };
        if (merged.discountType === 'PERCENT' && merged.discountValue > 100) {
          throw new AppError('A percentage must be between 1 and 100.', 400);
        }
        if (merged.discountType === 'FIXED' && merged.maxDiscount !== null && input.maxDiscount !== null) {
          throw new AppError('A maximum discount only applies to percentage coupons.', 400);
        }
        if (merged.startsAt && merged.endsAt && merged.startsAt >= merged.endsAt) {
          throw new AppError('The end date must be after the start date.', 400);
        }
        if (input.code && input.code !== before.code) {
          const used = await tx.couponRedemption.count({ where: { couponId: id } });
          if (used > 0) {throw new AppError('The code of a coupon that has been used cannot change.', 409);}
          const clash = await tx.coupon.findUnique({ where: { code: input.code }, select: { id: true } });
          if (clash) {throw new AppError(`A coupon with code ${input.code} already exists.`, 409);}
        }
        const saved = await tx.coupon.update({
          where: { id },
          data: { ...toData(input), ...(actor.sellerId ? { scope: 'PRODUCTS' as const } : {}) },
        });
        await tx.auditLog.create({
          data: {
            userId: admin.id,
            action: 'COUPON_UPDATED',
            entityType: 'COUPON',
            entityId: id,
            changesBefore: JSON.parse(JSON.stringify(before)),
            changesAfter: JSON.parse(JSON.stringify(saved)),
          },
        });
        return (await adminView(tx, [saved]))[0];
      }),
    'Admin Update Coupon'
  );

/** Soft delete: past orders keep their coupon reference and the code stays reserved. */
const deleteCoupon = (req: Request, mode: Mode) =>
  executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const actor = await resolveActor(tx, req.user?.email, mode);
        const admin = { id: actor.userId };
        const id = String(req.params.couponId);
        const before = await tx.coupon.findFirst({
          where: { id, deletedAt: null, ...ownedWhere(actor) },
          select: { id: true, code: true },
        });
        if (!before) {throw new AppError('Coupon not found.', 404);}
        await tx.coupon.update({ where: { id }, data: { deletedAt: new Date(), isActive: false } });
        await tx.auditLog.create({
          data: { userId: admin.id, action: 'COUPON_DELETED', entityType: 'COUPON', entityId: id, changesBefore: before },
        });
        return { id };
      }),
    'Admin Delete Coupon'
  );

export const couponService = { validateForUser, listCoupons, createCoupon, updateCoupon, deleteCoupon };
