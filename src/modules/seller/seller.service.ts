/* eslint-disable @typescript-eslint/explicit-function-return-type */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/**
 * Educational tools sellers: sign-up, shop profile, their products, their
 * sales, and the admin side (approve, reject, suspend, commission).
 *
 * Security: every seller route resolves the seller from the signed-in user on
 * the server and only ever touches rows that seller owns. Status, approved
 * price, commission, stock and ownership are never taken from the request.
 */
import crypto from 'crypto';
import { type Request } from 'express';
import { DatabaseQueryError, executeDbOperation } from '../../config/database.js';
import { ApplicationStatus, OrderStatus, Prisma, UserRole, UserStatus } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import { hash } from '../../utils/hashing.js';
import { decryptPhoneNumber, encryptPhoneNumber } from '../../utils/phoneNumber.js';
import { notificationService } from '../notification/notification.service.js';
import {
  AdminSellerActionSchema,
  changedFields,
  detailsFromInput,
  readPendingChanges,
  SellerCommissionSchema,
  SellerProductSchema,
  SellerSignupSchema,
  shopCanSell,
  shopDisplayName,
  shopSlugBase,
  UpdateShopSchema,
} from './seller.logic.js';

type Tx = Prisma.TransactionClient;

const transaction = <T>(name: string, work: (tx: Tx) => Promise<T>) =>
  executeDbOperation(db => db.$transaction(work, { timeout: 20000 }), name).catch((error: unknown) => {
    if (error instanceof DatabaseQueryError && error.cause instanceof AppError) {
      throw error.cause;
    }
    throw error;
  });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const queryText = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback);
const idParam = (value: unknown, label = 'Item') => {
  const id = queryText(value);
  if (!UUID.test(id)) {
    throw new AppError(`${label} not found.`, 404);
  }
  return id;
};

const LOGIN_USER_SELECT = {
  id: true,
  email: true,
  status: true,
  avatarUrl: true,
  assignedRole: { select: { role: true } },
  studentProfile: { select: { displayName: true } },
  sellerProfile: { select: { contactName: true } },
  emailVerificationTokenHash: true,
} satisfies Prisma.UserSelect;

const freeSlug = async (tx: Tx, name: string, seed: string, exceptId?: string) => {
  const base = shopSlugBase(name, seed);
  for (let i = 0; i < 30; i++) {
    const slug = i === 0 ? base : `${base}-${i + 1}`;
    const taken = await tx.sellerProfile.findFirst({
      where: { slug, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    });
    if (!taken) {
      return slug;
    }
  }
  return `shop-${crypto.randomBytes(5).toString('hex')}`;
};

const phoneColumns = (phone: string) => ({
  encryptedPhone: encryptPhoneNumber(phone),
  phoneLastFour: phone.slice(-4),
});

// ─── Sign-up ─────────────────────────────────────────────────────────────

/**
 * New account: STUDENT + SELLER roles and a pending shop. A signed-in user
 * applies with their own account (no password). Email verification works as
 * for other sign-ups; the controller sends the email.
 */
const register = (req: Request) => {
  const data = SellerSignupSchema.shape.body.parse(req.body);
  const email = data.email.trim();
  return transaction('Seller sign-up', async tx => {
    const existing = await tx.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: {
        id: true,
        email: true,
        status: true,
        deletedAt: true,
        sellerProfile: { select: { id: true, status: true } },
      },
    });
    const profileData = {
      contactName: data.contactName,
      shopName: data.shopName,
      address: data.address,
      district: data.district,
      ...phoneColumns(data.phoneNumber),
    };

    if (!existing) {
      if (!data.password) {
        throw new AppError('Please choose a password for your new account.', 400);
      }
      const seed = crypto.randomUUID();
      const user = await tx.user.create({
        data: {
          email,
          password: await hash(data.password),
          emailVerificationTokenHash: crypto.randomBytes(64).toString('hex'),
          emailVerificationExpires: new Date(Date.now() + 6 * 60 * 60 * 1000),
          studentProfile: {
            create: { displayName: data.contactName, ...phoneColumns(data.phoneNumber) },
          },
          assignedRole: { create: [{ role: UserRole.STUDENT }, { role: UserRole.SELLER }] },
          sellerProfile: {
            create: { ...profileData, slug: await freeSlug(tx, data.shopName ?? data.contactName, seed) },
          },
        },
        select: LOGIN_USER_SELECT,
      });
      return toLoginProfile(user);
    }

    const requester = req.user?.email?.toLowerCase();
    if (!requester || requester !== existing.email.toLowerCase()) {
      throw new AppError(
        'This email already has an Aloskill account. Please sign in with it first, then join as a seller.',
        401
      );
    }
    if (existing.deletedAt || existing.status === UserStatus.INACTIVE || existing.status === UserStatus.SUSPENDED) {
      throw new AppError('Your account has been deactivated or suspended.', 403);
    }
    const profile = existing.sellerProfile;
    if (profile && profile.status !== ApplicationStatus.REJECTED) {
      throw new AppError(
        profile.status === ApplicationStatus.PENDING
          ? 'Your shop is already under review.'
          : 'You already have a seller account. Open your seller dashboard.',
        409
      );
    }
    if (profile) {
      await tx.sellerProfile.update({
        where: { id: profile.id },
        data: { ...profileData, status: ApplicationStatus.PENDING, reviewNote: null, reviewedAt: null, reviewedById: null },
      });
    } else {
      await tx.sellerProfile.create({
        data: {
          ...profileData,
          slug: await freeSlug(tx, data.shopName ?? data.contactName, existing.id),
          user: { connect: { id: existing.id } },
        },
      });
    }
    await tx.userRoleAssignment.createMany({
      data: [{ userId: existing.id, role: UserRole.SELLER }],
      skipDuplicates: true,
    });
    const user = await tx.user.findUniqueOrThrow({ where: { id: existing.id }, select: LOGIN_USER_SELECT });
    return toLoginProfile({ ...user, emailVerificationTokenHash: null });
  });
};

const toLoginProfile = (user: Prisma.UserGetPayload<{ select: typeof LOGIN_USER_SELECT }>) => ({
  id: user.id,
  email: user.email,
  status: user.status,
  role: user.assignedRole.map(r => r.role),
  displayName: user.studentProfile?.displayName ?? user.sellerProfile?.contactName,
  profilePicture: user.avatarUrl,
  emailVerificationToken: user.emailVerificationTokenHash,
});

// ─── The signed-in seller ────────────────────────────────────────────────

/**
 * The seller behind this request. `approved` also requires the shop to be
 * approved and not suspended (needed to send products for review, sell and
 * be paid); without it a pending shop can still manage drafts.
 */
export async function sellerActor(tx: Tx, req: Request, { approved = false } = {}) {
  const email = req.user?.email;
  if (!email) {
    throw new AppError('Please sign in.', 401);
  }
  const user = await tx.user.findUnique({
    where: { email },
    select: {
      id: true,
      status: true,
      deletedAt: true,
      assignedRole: { select: { role: true } },
      sellerProfile: true,
    },
  });
  if (!user || user.deletedAt || user.status !== UserStatus.ACTIVE) {
    throw new AppError('An active, verified account is required.', 403);
  }
  const profile = user.sellerProfile;
  if (!profile || !user.assignedRole.some(r => r.role === UserRole.SELLER)) {
    throw new AppError('A seller account is required. Join as an educational tools seller first.', 403);
  }
  if (approved && !shopCanSell(profile)) {
    throw new AppError(
      profile.suspendedAt
        ? 'Your shop is suspended. Contact Aloskill support.'
        : 'Your shop must be approved by Aloskill first.',
      403
    );
  }
  return { userId: user.id, profile };
}

/** sellerActor in its own transaction (for routes outside this service). */
export const currentSeller = (req: Request) => transaction('Seller', tx => sellerActor(tx, req));

const shopView = (profile: Prisma.SellerProfileGetPayload<object>) => ({
  id: profile.id,
  slug: profile.slug,
  contactName: profile.contactName,
  shopName: profile.shopName,
  displayName: shopDisplayName(profile),
  logoUrl: profile.logoUrl,
  phoneLastFour: profile.phoneLastFour,
  address: profile.address,
  district: profile.district,
  status: profile.status,
  reviewNote: profile.reviewNote,
  reviewedAt: profile.reviewedAt,
  suspended: Boolean(profile.suspendedAt),
  suspendReason: profile.suspendReason,
  canSell: shopCanSell(profile),
  createdAt: profile.createdAt,
});

const getMe = (req: Request) =>
  transaction('Seller profile', async tx => {
    const { profile } = await sellerActor(tx, req);
    return shopView(profile);
  });

/** Shop details. A rejected shop that saves its details goes back for review. */
const updateMe = (req: Request) => {
  const input = UpdateShopSchema.parse(req.body ?? {});
  return transaction('Update shop', async tx => {
    const { userId, profile } = await sellerActor(tx, req);
    const { phoneNumber, ...rest } = input;
    const saved = await tx.sellerProfile.update({
      where: { id: profile.id },
      data: {
        ...rest,
        ...(phoneNumber ? phoneColumns(phoneNumber) : {}),
        ...(profile.status === ApplicationStatus.REJECTED
          ? { status: ApplicationStatus.PENDING, reviewNote: null, reviewedAt: null, reviewedById: null }
          : {}),
      },
    });
    await tx.auditLog.create({
      data: {
        userId,
        action: 'SELLER_PROFILE_UPDATED',
        entityType: 'SELLER',
        entityId: profile.id,
        changesAfter: JSON.parse(JSON.stringify({ ...rest, phoneChanged: Boolean(phoneNumber) })),
      },
    });
    return shopView(saved);
  });
};

// ─── Seller products ─────────────────────────────────────────────────────

const productView = (product: Prisma.ProductGetPayload<object>) => ({
  id: product.id,
  title: product.title,
  description: product.description,
  category: product.category,
  imageUrls: product.imageUrls,
  proposedPrice: Number(product.proposedPrice),
  approvedPrice: product.approvedPrice === null ? null : Number(product.approvedPrice),
  mrp: product.mrp === null ? null : Number(product.mrp),
  weight: product.weight,
  stock: product.stock,
  bookAuthor: product.bookAuthor,
  bookPublisher: product.bookPublisher,
  isbn: product.isbn,
  status: product.status,
  reviewNote: product.reviewNote,
  commissionRate: product.commissionRate === null ? null : Number(product.commissionRate),
  pendingChanges: product.pendingChanges ? readPendingChanges(product.pendingChanges) : null,
  pendingChangesAt: product.pendingChangesAt,
  changesReviewNote: product.changesReviewNote,
  createdAt: product.createdAt,
  updatedAt: product.updatedAt,
});

const assertCategory = async (tx: Tx, name: string) => {
  const category = await tx.productCategory.findFirst({
    where: { name: { equals: name, mode: 'insensitive' }, isActive: true },
    select: { name: true },
  });
  if (!category) {
    throw new AppError('Choose a category from the list.', 400);
  }
  return category.name;
};

const lockOwnProduct = async (tx: Tx, id: string, seller: { userId: string; profile: { id: string } }) => {
  await tx.$queryRaw`SELECT id FROM products WHERE id = ${id} FOR UPDATE`;
  const product = await tx.product.findFirst({
    where: { id, ownerId: seller.userId, sellerProfileId: seller.profile.id },
  });
  if (!product) {
    throw new AppError('Product not found.', 404);
  }
  return product;
};

const listMyProducts = (req: Request) =>
  transaction('Seller products', async tx => {
    const seller = await sellerActor(tx, req);
    const products = await tx.product.findMany({
      where: { sellerProfileId: seller.profile.id, ownerId: seller.userId },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: 500,
    });
    return products.map(productView);
  });

/**
 * Create, or edit one of the seller's own products.
 * - Draft or rejected: edited in place; status PENDING sends it for review.
 * - Pending: locked while an admin reviews it.
 * - Approved: the edit is stored as a change request; the live listing stays
 *   on sale unchanged until an admin approves the change.
 * - Suspended: only Aloskill can lift it.
 */
const saveMyProduct = (req: Request, editing: boolean) => {
  const input = SellerProductSchema.parse(req.body ?? {});
  return transaction('Save seller product', async tx => {
    const seller = await sellerActor(tx, req);
    if (input.status === 'PENDING' && !shopCanSell(seller.profile)) {
      throw new AppError(
        'You can save drafts now. Products can be sent for review once Aloskill approves your shop.',
        403
      );
    }
    const details = detailsFromInput({ ...input, category: await assertCategory(tx, input.category) });
    if (!editing) {
      const created = await tx.product.create({
        data: {
          ...details,
          ownerId: seller.userId,
          sellerProfileId: seller.profile.id,
          status: input.status,
        },
      });
      await audit(tx, seller.userId, created.id, 'SELLER_PRODUCT_CREATED', { ...details, status: input.status });
      return productView(created);
    }

    const old = await lockOwnProduct(tx, idParam(req.params.id, 'Product'), seller);
    if (old.status === 'PENDING') {
      throw new AppError('This product is being reviewed. You can edit it after Aloskill decides.', 409);
    }
    if (old.status === 'SUSPENDED') {
      throw new AppError('Aloskill suspended this product. Contact support to change it.', 409);
    }
    if (old.status === 'APPROVED') {
      const changes = changedFields(
        { ...old, approvedPrice: old.approvedPrice, mrp: old.mrp === null ? null : old.mrp.toFixed(2) },
        details
      );
      const none = Object.keys(changes).length === 0;
      const saved = await tx.product.update({
        where: { id: old.id },
        data: none
          ? { pendingChanges: Prisma.DbNull, pendingChangesAt: null }
          : { pendingChanges: changes, pendingChangesAt: new Date(), changesReviewNote: null },
      });
      await audit(tx, seller.userId, old.id, none ? 'SELLER_PRODUCT_CHANGE_WITHDRAWN' : 'SELLER_PRODUCT_CHANGE_REQUESTED', changes);
      return productView(saved);
    }
    const saved = await tx.product.update({
      where: { id: old.id },
      data: { ...details, status: input.status, reviewNote: null },
    });
    await audit(tx, seller.userId, old.id, 'SELLER_PRODUCT_UPDATED', { ...details, status: input.status });
    return productView(saved);
  });
};

/** Drop a waiting change request; the live listing is untouched. */
const withdrawChanges = (req: Request) =>
  transaction('Withdraw product change', async tx => {
    const seller = await sellerActor(tx, req);
    const old = await lockOwnProduct(tx, idParam(req.params.id, 'Product'), seller);
    const saved = await tx.product.update({
      where: { id: old.id },
      data: { pendingChanges: Prisma.DbNull, pendingChangesAt: null },
    });
    await audit(tx, seller.userId, old.id, 'SELLER_PRODUCT_CHANGE_WITHDRAWN', {});
    return productView(saved);
  });

/** Only products that were never on sale can be deleted. */
const deleteMyProduct = (req: Request) =>
  transaction('Delete seller product', async tx => {
    const seller = await sellerActor(tx, req);
    const old = await lockOwnProduct(tx, idParam(req.params.id, 'Product'), seller);
    if (!['DRAFT', 'REJECTED'].includes(old.status)) {
      throw new AppError('Only drafts and rejected products can be deleted.', 409);
    }
    const used = await tx.orderItem.count({ where: { productId: old.id } });
    if (used > 0) {
      throw new AppError('This product has orders, so it cannot be deleted.', 409);
    }
    await tx.product.delete({ where: { id: old.id } });
    await audit(tx, seller.userId, old.id, 'SELLER_PRODUCT_DELETED', { title: old.title });
    return { id: old.id };
  });

const audit = (tx: Tx, userId: string, entityId: string, action: string, data: unknown) =>
  tx.auditLog.create({
    data: { userId, entityId, entityType: 'PRODUCT', action, changesAfter: JSON.parse(JSON.stringify(data ?? {})) },
  });

// ─── Sales ───────────────────────────────────────────────────────────────

/** Orders in these states are real sales (COD orders count once confirmed). */
const SOLD_STATUSES: OrderStatus[] = [
  OrderStatus.PAID,
  OrderStatus.CONFIRMED,
  OrderStatus.PROCESSING,
  OrderStatus.SHIPPED,
  OrderStatus.OUT_FOR_DELIVERY,
  OrderStatus.DELIVERED,
];

/**
 * Lines of the seller's products in orders. Buyers' names, phones and
 * addresses are never included: Aloskill packs and ships.
 */
const mySales = (req: Request) =>
  transaction('Seller sales', async tx => {
    const seller = await sellerActor(tx, req);
    const page = Math.max(1, Math.min(10_000, Number(req.query.page) || 1));
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 20));
    const status = queryText(req.query.status, 'all');
    const statusFilter: Prisma.OrderWhereInput =
      status === 'open'
        ? { status: { in: ['PAID', 'CONFIRMED', 'PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY'] } }
        : status === 'delivered'
          ? { status: 'DELIVERED' }
          : status === 'cancelled'
            ? { status: { in: ['CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED'] } }
            : status === 'pending'
              ? { status: 'PENDING' }
              : {};
    const where: Prisma.OrderItemWhereInput = {
      product: { sellerProfileId: seller.profile.id },
      order: statusFilter,
    };
    const [rows, total] = await Promise.all([
      tx.orderItem.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          quantity: true,
          price: true,
          discountAmount: true,
          bundleId: true,
          createdAt: true,
          product: { select: { id: true, title: true, imageUrls: true } },
          order: {
            select: {
              id: true,
              status: true,
              paymentMethod: true,
              createdAt: true,
              deliveryCourierName: true,
              deliveryTrackingNumber: true,
            },
          },
          financialEntries: {
            select: { kind: true, instructorEarning: true, commissionAmount: true, status: true, availableAt: true },
          },
        },
      }),
      tx.orderItem.count({ where }),
    ]);
    return {
      items: rows.map(row => {
        const sale = row.financialEntries.find(e => e.kind === 'SALE');
        const refunded = row.financialEntries.some(e => e.kind === 'REFUND');
        return {
          id: row.id,
          orderId: row.order.id,
          orderNumber: row.order.id.slice(0, 8).toUpperCase(),
          orderedAt: row.order.createdAt,
          orderStatus: row.order.status,
          cashOnDelivery: row.order.paymentMethod === 'CASH_ON_DELIVERY',
          courierName: row.order.deliveryCourierName,
          trackingNumber: row.order.deliveryTrackingNumber,
          product: { id: row.product!.id, title: row.product!.title, image: row.product!.imageUrls[0] ?? null },
          quantity: row.quantity,
          lineTotal: Number(row.price),
          couponDiscount: Number(row.discountAmount),
          inCombo: Boolean(row.bundleId),
          earning: sale ? Number(sale.instructorEarning) : null,
          commission: sale ? Number(sale.commissionAmount) : null,
          earningStatus: refunded ? 'REFUNDED' : sale ? sale.status : 'NOT_YET',
          availableAt: sale?.availableAt ?? null,
        };
      }),
      pagination: { page, limit, total, hasMore: page * limit < total },
    };
  });

const overview = (req: Request) =>
  transaction('Seller overview', async tx => {
    const seller = await sellerActor(tx, req);
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    const [byStatus, waitingChanges, lowStock, soldThisMonth, earnings] = await Promise.all([
      tx.product.groupBy({
        by: ['status'],
        where: { sellerProfileId: seller.profile.id },
        _count: { _all: true },
      }),
      tx.product.count({ where: { sellerProfileId: seller.profile.id, pendingChanges: { not: Prisma.DbNull } } }),
      tx.product.count({ where: { sellerProfileId: seller.profile.id, status: 'APPROVED', stock: { lte: 3 } } }),
      tx.orderItem.aggregate({
        where: {
          product: { sellerProfileId: seller.profile.id },
          order: { status: { in: SOLD_STATUSES }, createdAt: { gte: monthStart } },
        },
        _sum: { quantity: true, price: true },
      }),
      tx.financialEntry.groupBy({
        by: ['status'],
        where: { instructorId: seller.userId, productType: 'PRODUCT' },
        _sum: { instructorEarning: true },
      }),
    ]);
    const count = (s: string) => byStatus.find(r => r.status === s)?._count._all ?? 0;
    return {
      shop: shopView(seller.profile),
      products: {
        draft: count('DRAFT'),
        pending: count('PENDING'),
        approved: count('APPROVED'),
        rejected: count('REJECTED'),
        suspended: count('SUSPENDED'),
        changesWaiting: waitingChanges,
        lowStock,
      },
      thisMonth: {
        unitsSold: soldThisMonth._sum.quantity ?? 0,
        salesAmount: Number(soldThisMonth._sum.price ?? 0),
      },
      earnings: {
        pending: Number(earnings.find(e => e.status === 'PENDING')?._sum.instructorEarning ?? 0),
        available: Number(earnings.find(e => e.status === 'AVAILABLE')?._sum.instructorEarning ?? 0),
      },
    };
  });

// ─── Admin ───────────────────────────────────────────────────────────────

const requireAdminUser = async (tx: Tx, req: Request) => {
  const user = await tx.user.findUnique({
    where: { email: req.user?.email ?? '' },
    select: { id: true, deletedAt: true, status: true, assignedRole: { select: { role: true } } },
  });
  if (!user || user.deletedAt || user.status !== UserStatus.ACTIVE || !user.assignedRole.some(r => r.role === UserRole.ADMIN)) {
    throw new AppError('Admin access required.', 403);
  }
  return user;
};

const adminList = (req: Request) =>
  transaction('Admin sellers', async tx => {
    await requireAdminUser(tx, req);
    const page = Math.max(1, Math.min(10_000, Number(req.query.page) || 1));
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 20));
    const status = queryText(req.query.status, 'all').toUpperCase();
    const search = queryText(req.query.search).trim().slice(0, 100);
    const where: Prisma.SellerProfileWhereInput = {
      ...(status === 'SUSPENDED'
        ? { suspendedAt: { not: null } }
        : ['PENDING', 'APPROVED', 'REJECTED'].includes(status)
          ? { status: status as ApplicationStatus, suspendedAt: null }
          : {}),
      ...(search
        ? {
            OR: [
              { shopName: { contains: search, mode: 'insensitive' } },
              { contactName: { contains: search, mode: 'insensitive' } },
              { user: { email: { contains: search, mode: 'insensitive' } } },
              { district: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      tx.sellerProfile.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        include: {
          user: { select: { email: true, status: true, isEmailVerified: true } },
          _count: { select: { products: true } },
        },
      }),
      tx.sellerProfile.count({ where }),
    ]);
    return {
      items: rows.map(row => ({
        ...shopView(row),
        email: row.user.email,
        accountStatus: row.user.status,
        emailVerified: row.user.isEmailVerified,
        productCount: row._count.products,
        productCommissionRate: row.productCommissionRate === null ? null : Number(row.productCommissionRate),
      })),
      pagination: { page, limit, total, hasMore: page * limit < total },
    };
  });

/** Admin view of one shop, with the full phone number for a verification call. */
const adminDetail = (req: Request) =>
  transaction('Admin seller detail', async tx => {
    await requireAdminUser(tx, req);
    const row = await tx.sellerProfile.findUnique({
      where: { id: idParam(req.params.id, 'Seller') },
      include: { user: { select: { email: true, status: true, isEmailVerified: true, createdAt: true } } },
    });
    if (!row) {
      throw new AppError('Seller not found.', 404);
    }
    return {
      ...shopView(row),
      phoneNumber: decryptPhoneNumber(row.encryptedPhone),
      email: row.user.email,
      accountStatus: row.user.status,
      emailVerified: row.user.isEmailVerified,
      productCommissionRate: row.productCommissionRate === null ? null : Number(row.productCommissionRate),
    };
  });

/**
 * Approve or reject a pending shop, or suspend / restore an approved one.
 * Suspending hides the seller's products and combos and stops their coupons
 * and payout requests (all checks read the shop's state at use time).
 */
const adminDecide = async (req: Request) => {
  const input = AdminSellerActionSchema.parse(req.body ?? {});
  const note = input.note?.trim() ? input.note.trim() : null;
  const result = await transaction('Admin seller decision', async tx => {
    const admin = await requireAdminUser(tx, req);
    const id = idParam(req.params.id, 'Seller');
    await tx.$queryRaw`SELECT id FROM seller_profiles WHERE id = ${id} FOR UPDATE`;
    const before = await tx.sellerProfile.findUnique({ where: { id } });
    if (!before) {
      throw new AppError('Seller not found.', 404);
    }
    let data: Prisma.SellerProfileUpdateInput;
    if (input.action === 'APPROVE' || input.action === 'REJECT') {
      if (before.status !== ApplicationStatus.PENDING) {
        throw new AppError('This shop is no longer waiting for review. Refresh the list.', 409);
      }
      data = {
        status: input.action === 'APPROVE' ? ApplicationStatus.APPROVED : ApplicationStatus.REJECTED,
        reviewNote: note,
        reviewedById: admin.id,
        reviewedAt: new Date(),
      };
    } else if (input.action === 'SUSPEND') {
      if (before.suspendedAt) {
        throw new AppError('This shop is already suspended.', 409);
      }
      data = { suspendedAt: new Date(), suspendReason: note };
    } else {
      if (!before.suspendedAt) {
        throw new AppError('This shop is not suspended.', 409);
      }
      data = { suspendedAt: null, suspendReason: null };
    }
    const saved = await tx.sellerProfile.update({ where: { id }, data });
    await tx.auditLog.create({
      data: {
        userId: admin.id,
        action: `SELLER_${input.action}`,
        entityType: 'SELLER',
        entityId: id,
        changesBefore: { status: before.status, suspendedAt: before.suspendedAt },
        changesAfter: { status: saved.status, suspendedAt: saved.suspendedAt, note },
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
      },
    });
    return { saved, adminId: admin.id };
  });
  const titles = {
    APPROVE: 'Your shop is approved',
    REJECT: 'Your shop application was not approved',
    SUSPEND: 'Your shop is suspended',
    UNSUSPEND: 'Your shop is active again',
  } as const;
  await notificationService.create({
    userId: result.saved.userId,
    actorId: result.adminId,
    type: 'APPROVAL_UPDATE',
    title: titles[input.action],
    message:
      note ??
      (input.action === 'APPROVE' ? 'You can now send products for review from your seller dashboard.' : null),
    entityType: 'SELLER',
    entityId: result.saved.id,
    actionUrl: '/dashboard/seller',
  });
  return shopView(result.saved);
};

const adminSetCommission = (req: Request) => {
  const input = SellerCommissionSchema.parse(req.body ?? {});
  return transaction('Admin seller commission', async tx => {
    const admin = await requireAdminUser(tx, req);
    const id = idParam(req.params.id, 'Seller');
    const before = await tx.sellerProfile.findUnique({ where: { id }, select: { productCommissionRate: true } });
    if (!before) {
      throw new AppError('Seller not found.', 404);
    }
    const saved = await tx.sellerProfile.update({
      where: { id },
      data: { productCommissionRate: input.productCommissionRate },
    });
    await tx.auditLog.create({
      data: {
        userId: admin.id,
        action: 'SELLER_COMMISSION_UPDATED',
        entityType: 'SELLER',
        entityId: id,
        changesBefore: { productCommissionRate: before.productCommissionRate?.toFixed(2) ?? null },
        changesAfter: { productCommissionRate: input.productCommissionRate },
      },
    });
    return { id, productCommissionRate: saved.productCommissionRate === null ? null : Number(saved.productCommissionRate) };
  });
};

export const sellerService = {
  register,
  getMe,
  updateMe,
  listMyProducts,
  saveMyProduct,
  withdrawChanges,
  deleteMyProduct,
  mySales,
  overview,
  adminList,
  adminDetail,
  adminDecide,
  adminSetCommission,
};
