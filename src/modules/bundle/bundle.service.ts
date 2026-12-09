/* eslint-disable require-await */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { randomBytes } from 'node:crypto';
import { type Request } from 'express';
import { executeDbOperation } from '../../config/database.js';
import { OrderStatus, type Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import { money, scaled } from '../finance/finance.math.js';
import { effectiveCoursePrice } from '../order/checkout.pricing.js';
import { type BundleRule, bundleKey } from './bundle.logic.js';
import {
  AdminBundleStatusSchema,
  CreateBundleSchema,
  ListBundlesQuerySchema,
  UpdateBundleSchema,
} from './bundle.validation.js';

/** Orders in these states count as sales of a bundle. */
const SOLD: OrderStatus[] = [
  OrderStatus.PAID,
  OrderStatus.CONFIRMED,
  OrderStatus.PROCESSING,
  OrderStatus.SHIPPED,
  OrderStatus.OUT_FOR_DELIVERY,
  OrderStatus.DELIVERED,
];

const courseSelect = {
  id: true,
  title: true,
  thumbnailUrl: true,
  status: true,
  deletedAt: true,
  createdById: true,
  originalPrice: true,
  discountPrice: true,
  isDiscountActive: true,
  discountEndDate: true,
  category: { select: { name: true } },
} satisfies Prisma.CourseSelect;

const bookSelect = {
  id: true,
  title: true,
  author: true,
  coverImage: true,
  status: true,
  deletedAt: true,
  ownerId: true,
  formats: true,
  weight: true,
  physicalRegularPrice: true,
  physicalSalePrice: true,
  digitalRegularPrice: true,
  digitalSalePrice: true,
  category: { select: { name: true } },
} satisfies Prisma.BookSelect;

const bundleInclude = {
  items: {
    orderBy: { position: 'asc' },
    select: { course: { select: courseSelect }, book: { select: bookSelect } },
  },
} satisfies Prisma.BundleInclude;

type BundleRow = Prisma.BundleGetPayload<{ include: typeof bundleInclude }>;
type CourseRow = Prisma.CourseGetPayload<{ select: typeof courseSelect }>;
type BookRow = Prisma.BookGetPayload<{ select: typeof bookSelect }>;

const ebookPrice = (book: BookRow) => book.digitalSalePrice ?? book.digitalRegularPrice;
const courseAvailable = (c: CourseRow) => c.status === 'PUBLISHED' && !c.deletedAt;
const bookAvailable = (b: BookRow) =>
  b.status === 'APPROVED' && !b.deletedAt && b.formats.includes('E_BOOK') && ebookPrice(b) !== null;

/** Bundle as buyers and owners see it, priced at today's item prices. */
const view = (bundle: BundleRow, instructorName?: string) => {
  let regular = 0n;
  let available = true;
  type ItemView = {
    type: 'course' | 'ebook';
    id: string;
    title: string;
    image: string | null;
    price: number | null;
    available: boolean;
  };
  const items = bundle.items.flatMap((row): ItemView[] => {
    if (row.course) {
      const ok = courseAvailable(row.course);
      available &&= ok;
      const price = effectiveCoursePrice(row.course);
      regular += scaled(price);
      return [
        {
          type: 'course',
          id: row.course.id,
          title: row.course.title,
          image: row.course.thumbnailUrl,
          price: Number(price),
          available: ok,
        },
      ];
    }
    if (row.book) {
      const ok = bookAvailable(row.book);
      available &&= ok;
      const price = ebookPrice(row.book);
      regular += price === null ? 0n : scaled(String(price));
      return [
        {
          type: 'ebook',
          id: row.book.id,
          title: row.book.title,
          image: row.book.coverImage,
          price: price === null ? null : Number(price),
          available: ok,
        },
      ];
    }
    return [];
  });
  const price = scaled(String(bundle.price));
  const pay = price < regular ? price : regular;
  return {
    id: bundle.id,
    slug: bundle.slug,
    title: bundle.title,
    description: bundle.description,
    price: Number(money(pay)),
    listPrice: Number(bundle.price),
    regularTotal: Number(money(regular)),
    savings: Number(money(regular - pay)),
    isActive: bundle.isActive,
    disabledByAdmin: Boolean(bundle.disabledByAdminAt),
    disabledReason: bundle.disabledReason,
    available: available && items.length >= 2,
    instructorId: bundle.instructorId,
    instructorName: instructorName ?? null,
    items,
    createdAt: bundle.createdAt,
  };
};

const instructorNames = async (tx: Prisma.TransactionClient, ids: string[]) =>
  new Map(
    (
      await tx.instructorProfile.findMany({
        where: { id: { in: [...new Set(ids)] } },
        select: { id: true, displayName: true, status: true, deletedAt: true },
      })
    ).map(p => [p.id, p])
  );

const liveWhere: Prisma.BundleWhereInput = { deletedAt: null, isActive: true, disabledByAdminAt: null };

// ─── Buyers ──────────────────────────────────────────────────────────────

const listPublic = async (req: Request) => {
  const q = ListBundlesQuerySchema.parse(req.query);
  return executeDbOperation(async prisma => {
    const rows = await prisma.bundle.findMany({
      where: {
        ...liveWhere,
        ...(q.search ? { title: { contains: q.search, mode: 'insensitive' } } : {}),
        ...(q.kind === 'books' ? { items: { some: {}, every: { courseId: null } } } : {}),
      },
      include: bundleInclude,
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const owners = await instructorNames(prisma, rows.map(r => r.instructorId));
    const visible = rows
      .filter(r => {
        const o = owners.get(r.instructorId);
        return o && !o.deletedAt && o.status === 'APPROVED';
      })
      .map(r => view(r, owners.get(r.instructorId)?.displayName))
      .filter(b => b.available);
    const start = (q.page - 1) * q.limit;
    return {
      items: visible.slice(start, start + q.limit),
      pagination: { page: q.page, limit: q.limit, total: visible.length, hasMore: start + q.limit < visible.length },
    };
  }, 'List bundles');
};

const loadLive = async (tx: Prisma.TransactionClient, where: Prisma.BundleWhereUniqueInput) => {
  const bundle = await tx.bundle.findUnique({ where, include: bundleInclude });
  if (!bundle || bundle.deletedAt || !bundle.isActive || bundle.disabledByAdminAt) {
    throw new AppError('This bundle is not available.', 404);
  }
  const owner = (await instructorNames(tx, [bundle.instructorId])).get(bundle.instructorId);
  if (!owner || owner.deletedAt || owner.status !== 'APPROVED') {
    throw new AppError('This bundle is not available.', 404);
  }
  const shown = view(bundle, owner.displayName);
  if (!shown.available) {
    throw new AppError('An item in this bundle is no longer for sale, so the bundle is unavailable.', 409);
  }
  return { bundle, shown };
};

const getPublic = async (req: Request) => {
  const slug = String(req.params.slug ?? '').slice(0, 140);
  return executeDbOperation(async prisma => (await loadLive(prisma, { slug })).shown, 'Get bundle');
};

/** Items in the shape the checkout page already uses for courses and books. */
const getForCheckout = async (req: Request) => {
  const id = String(req.params.bundleId ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) {throw new AppError('Bundle not found.', 404);}
  return executeDbOperation(async prisma => {
    const { bundle, shown } = await loadLive(prisma, { id });
    const courses = bundle.items.flatMap(({ course: c }) =>
      c
        ? [
            {
              id: c.id,
              title: c.title,
              category: c.category?.name,
              thumbnailUrl: c.thumbnailUrl ?? undefined,
              originalPrice: Number(c.originalPrice),
              discountPrice: Number(effectiveCoursePrice(c)),
            },
          ]
        : []
    );
    const books = bundle.items.flatMap(({ book: b }) =>
      b
        ? [
            {
              id: b.id,
              title: b.title,
              category: b.category?.name,
              thumbnailUrl: b.coverImage ?? undefined,
              weight: Number(b.weight),
              physicalRegularPrice: b.physicalRegularPrice === null ? null : Number(b.physicalRegularPrice),
              physicalSalePrice: b.physicalSalePrice === null ? null : Number(b.physicalSalePrice),
              digitalRegularPrice: b.digitalRegularPrice === null ? null : Number(b.digitalRegularPrice),
              digitalSalePrice: b.digitalSalePrice === null ? null : Number(b.digitalSalePrice),
              hasDigital: true,
            },
          ]
        : []
    );
    return { bundle: shown, courses, books };
  }, 'Get bundle for checkout');
};

/**
 * Pricing rules for the bundles in a checkout. Throws if any bundle or any of
 * its items can no longer be sold.
 */
export async function loadBundleRules(tx: Prisma.TransactionClient, bundleIds: string[]): Promise<BundleRule[]> {
  const rules: BundleRule[] = [];
  for (const id of bundleIds) {
    const { bundle } = await loadLive(tx, { id });
    rules.push({
      id: bundle.id,
      title: bundle.title,
      price: scaled(String(bundle.price)),
      keys: bundle.items.flatMap(row =>
        row.course ? [bundleKey('course', row.course.id)] : row.book ? [bundleKey('ebook', row.book.id)] : []
      ),
    });
  }
  return rules;
}

// ─── Instructors ─────────────────────────────────────────────────────────

const resolveInstructor = async (tx: Prisma.TransactionClient, email: string | undefined) => {
  if (!email) {throw new AppError('Please sign in.', 401);}
  const user = await tx.user.findUnique({
    where: { email, deletedAt: null, status: 'ACTIVE' },
    select: { id: true, instructorProfile: { select: { id: true, status: true, deletedAt: true, displayName: true } } },
  });
  const profile = user?.instructorProfile;
  if (!user || !profile || profile.deletedAt || profile.status !== 'APPROVED') {
    throw new AppError('An approved instructor account is required to manage bundles.', 403);
  }
  return { userId: user.id, instructorId: profile.id, displayName: profile.displayName };
};

/** Own published courses and own approved e-books that can go in a bundle. */
const eligibleItems = async (req: Request) =>
  executeDbOperation(async prisma => {
    const me = await resolveInstructor(prisma, req.user?.email);
    const [courses, books] = await Promise.all([
      prisma.course.findMany({
        where: { createdById: me.instructorId, status: 'PUBLISHED', deletedAt: null },
        select: courseSelect,
        orderBy: { title: 'asc' },
        take: 500,
      }),
      prisma.book.findMany({
        where: { ownerId: me.userId, status: 'APPROVED', deletedAt: null, formats: { has: 'E_BOOK' } },
        select: bookSelect,
        orderBy: { title: 'asc' },
        take: 500,
      }),
    ]);
    return {
      courses: courses.map(c => ({ id: c.id, title: c.title, image: c.thumbnailUrl, price: Number(effectiveCoursePrice(c)) })),
      books: books
        .filter(bookAvailable)
        .map(b => ({ id: b.id, title: b.title, image: b.coverImage, price: Number(ebookPrice(b)) })),
    };
  }, 'Bundle eligible items');

/** Checks the items belong to this instructor and are for sale; returns their normal total. */
const checkItems = async (
  tx: Prisma.TransactionClient,
  me: { userId: string; instructorId: string },
  courseIds: string[],
  bookIds: string[]
) => {
  const [courses, books] = await Promise.all([
    tx.course.findMany({ where: { id: { in: courseIds } }, select: courseSelect }),
    tx.book.findMany({ where: { id: { in: bookIds } }, select: bookSelect }),
  ]);
  if (
    courses.length !== courseIds.length ||
    books.length !== bookIds.length ||
    courses.some(c => c.createdById !== me.instructorId) ||
    books.some(b => b.ownerId !== me.userId)
  ) {
    throw new AppError('You can only bundle your own courses and e-books.', 403);
  }
  const unavailable = [...courses.filter(c => !courseAvailable(c)), ...books.filter(b => !bookAvailable(b))];
  if (unavailable.length) {
    throw new AppError(
      `${unavailable.map(i => i.title).join(', ')} cannot be bundled. Only published courses and approved e-books with a price can be.`,
      409
    );
  }
  return (
    courses.reduce((sum, c) => sum + scaled(effectiveCoursePrice(c)), 0n) +
    books.reduce((sum, b) => sum + scaled(String(ebookPrice(b))), 0n)
  );
};

const assertSaving = (price: number, regular: bigint) => {
  if (scaled(price.toFixed(2)) >= regular) {
    throw new AppError(
      `The bundle price must be lower than the items' normal total of ৳${money(regular)}.`,
      400
    );
  }
};

const slugFor = (title: string) =>
  `${
    title
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 120) || 'bundle'
  }-${randomBytes(3).toString('hex')}`;

const itemRows = (courseIds: string[], bookIds: string[]) => [
  ...courseIds.map((courseId, position) => ({ courseId, position })),
  ...bookIds.map((bookId, i) => ({ bookId, position: courseIds.length + i })),
];

const salesFor = async (tx: Prisma.TransactionClient, bundleIds: string[]) => {
  const rows = await tx.orderItem.groupBy({
    by: ['bundleId', 'orderId'],
    where: { bundleId: { in: bundleIds }, order: { status: { in: SOLD } } },
  });
  const counts = new Map<string, number>();
  rows.forEach(r => r.bundleId && counts.set(r.bundleId, (counts.get(r.bundleId) ?? 0) + 1));
  return counts;
};

const listOwn = async (req: Request) =>
  executeDbOperation(async prisma => {
    const me = await resolveInstructor(prisma, req.user?.email);
    const rows = await prisma.bundle.findMany({
      where: { instructorId: me.instructorId, deletedAt: null },
      include: bundleInclude,
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const sales = await salesFor(prisma, rows.map(r => r.id));
    return rows.map(r => ({ ...view(r, me.displayName), sales: sales.get(r.id) ?? 0 }));
  }, 'List own bundles');

const createOwn = async (req: Request) => {
  const input = CreateBundleSchema.parse(req.body ?? {});
  return executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const me = await resolveInstructor(tx, req.user?.email);
        const regular = await checkItems(tx, me, input.courseIds, input.bookIds);
        assertSaving(input.price, regular);
        const bundle = await tx.bundle.create({
          data: {
            instructorId: me.instructorId,
            title: input.title,
            slug: slugFor(input.title),
            description: input.description ?? null,
            price: input.price,
            isActive: input.isActive,
            items: { create: itemRows(input.courseIds, input.bookIds) },
          },
          include: bundleInclude,
        });
        return { ...view(bundle, me.displayName), sales: 0 };
      }),
    'Create bundle'
  );
};

const ownBundle = async (tx: Prisma.TransactionClient, id: string, instructorId: string) => {
  const bundle = await tx.bundle.findFirst({ where: { id, instructorId, deletedAt: null }, include: bundleInclude });
  if (!bundle) {throw new AppError('Bundle not found.', 404);}
  return bundle;
};

const updateOwn = async (req: Request) => {
  const input = UpdateBundleSchema.parse(req.body ?? {});
  const id = String(req.params.bundleId ?? '');
  return executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const me = await resolveInstructor(tx, req.user?.email);
        const before = await ownBundle(tx, id, me.instructorId);
        if (input.isActive && before.disabledByAdminAt) {
          throw new AppError('An admin turned this bundle off. Contact support to turn it back on.', 403);
        }
        const courseIds = input.courseIds ?? before.items.flatMap(i => (i.course ? [i.course.id] : []));
        const bookIds = input.bookIds ?? before.items.flatMap(i => (i.book ? [i.book.id] : []));
        if (input.price !== undefined || input.courseIds !== undefined) {
          const regular = await checkItems(tx, me, courseIds, bookIds);
          assertSaving(input.price ?? Number(before.price), regular);
        }
        if (input.courseIds !== undefined) {
          await tx.bundleItem.deleteMany({ where: { bundleId: id } });
          await tx.bundleItem.createMany({ data: itemRows(courseIds, bookIds).map(r => ({ ...r, bundleId: id })) });
        }
        const saved = await tx.bundle.update({
          where: { id },
          data: {
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.price !== undefined ? { price: input.price } : {}),
            ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          },
          include: bundleInclude,
        });
        const sales = await salesFor(tx, [id]);
        return { ...view(saved, me.displayName), sales: sales.get(id) ?? 0 };
      }),
    'Update bundle'
  );
};

const deleteOwn = async (req: Request) => {
  const id = String(req.params.bundleId ?? '');
  return executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const me = await resolveInstructor(tx, req.user?.email);
        await ownBundle(tx, id, me.instructorId);
        await tx.bundle.update({ where: { id }, data: { deletedAt: new Date(), isActive: false } });
        return { id };
      }),
    'Delete bundle'
  );
};

// ─── Admin ───────────────────────────────────────────────────────────────

const requireAdminUser = async (tx: Prisma.TransactionClient, email: string | undefined) => {
  if (!email) {throw new AppError('Admin access required.', 403);}
  const user = await tx.user.findUnique({
    where: { email, deletedAt: null, status: 'ACTIVE' },
    select: { id: true, assignedRole: { select: { role: true } } },
  });
  if (!user?.assignedRole.some(r => ['ADMIN', 'SUPERADMIN'].includes(String(r.role)))) {
    throw new AppError('Admin access required.', 403);
  }
  return user;
};

const listAdmin = async (req: Request) => {
  const q = ListBundlesQuerySchema.parse(req.query);
  return executeDbOperation(async prisma => {
    await requireAdminUser(prisma, req.user?.email);
    const where: Prisma.BundleWhereInput = {
      deletedAt: null,
      ...(q.status === 'active' ? liveWhere : {}),
      ...(q.status === 'inactive' ? { isActive: false, disabledByAdminAt: null } : {}),
      ...(q.status === 'disabled' ? { disabledByAdminAt: { not: null } } : {}),
      ...(q.search ? { title: { contains: q.search, mode: 'insensitive' } } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.bundle.findMany({
        where,
        include: bundleInclude,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.bundle.count({ where }),
    ]);
    const [owners, sales] = await Promise.all([
      instructorNames(prisma, rows.map(r => r.instructorId)),
      salesFor(prisma, rows.map(r => r.id)),
    ]);
    return {
      items: rows.map(r => ({ ...view(r, owners.get(r.instructorId)?.displayName), sales: sales.get(r.id) ?? 0 })),
      pagination: { page: q.page, limit: q.limit, total, hasMore: q.page * q.limit < total },
    };
  }, 'Admin list bundles');
};

const setAdminStatus = async (req: Request) => {
  const input = AdminBundleStatusSchema.parse(req.body ?? {});
  const id = String(req.params.bundleId ?? '');
  return executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const admin = await requireAdminUser(tx, req.user?.email);
        const before = await tx.bundle.findFirst({ where: { id, deletedAt: null } });
        if (!before) {throw new AppError('Bundle not found.', 404);}
        const saved = await tx.bundle.update({
          where: { id },
          data:
            input.action === 'disable'
              ? { disabledByAdminAt: new Date(), disabledReason: input.reason ?? null }
              : { disabledByAdminAt: null, disabledReason: null },
          include: bundleInclude,
        });
        await tx.auditLog.create({
          data: {
            userId: admin.id,
            action: input.action === 'disable' ? 'BUNDLE_DISABLED' : 'BUNDLE_ENABLED',
            entityType: 'BUNDLE',
            entityId: id,
            changesBefore: { disabledByAdminAt: before.disabledByAdminAt, disabledReason: before.disabledReason },
            changesAfter: { disabledByAdminAt: saved.disabledByAdminAt, disabledReason: saved.disabledReason },
          },
        });
        const owners = await instructorNames(tx, [saved.instructorId]);
        return view(saved, owners.get(saved.instructorId)?.displayName);
      }),
    'Admin set bundle status'
  );
};

export const bundleService = {
  listPublic,
  getPublic,
  getForCheckout,
  eligibleItems,
  listOwn,
  createOwn,
  updateOwn,
  deleteOwn,
  listAdmin,
  setAdminStatus,
};
