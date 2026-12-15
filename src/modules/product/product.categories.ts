/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * Admin → Products → Categories: the list sellers choose from and buyers
 * filter by. Renaming a category renames it on every product that uses it, so
 * filters keep working. Hiding a category keeps its products on sale but stops
 * new products from choosing it.
 */
import express, { type Request } from 'express';
import { z } from 'zod';
import { DatabaseQueryError, executeDbOperation } from '../../config/database.js';
import type { Prisma } from '../../generated/client.js';
import { requireAdmin } from '../../middleware/auth.js';
import { AppError } from '../../middleware/errorHandler.js';
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { slugifyCategory } from '../admin/admin.categories.js';

type Tx = Prisma.TransactionClient;
const transaction = <T>(work: (tx: Tx) => Promise<T>) =>
  executeDbOperation(db => db.$transaction(work, { timeout: 20000 }), 'Product categories').catch((error: unknown) => {
    if (error instanceof DatabaseQueryError && error.cause instanceof AppError) {throw error.cause;}
    throw error;
  });

const name = z
  .string()
  .trim()
  .min(2, 'Category name must be at least 2 characters.')
  .max(80, 'Category name must be at most 80 characters.')
  .regex(/^[^<>]*$/, 'Category name must not contain < or >.');
const createSchema = z.object({ name, position: z.number().int().min(0).max(10000).optional() }).strict();
const updateSchema = z
  .object({ name: name.optional(), position: z.number().int().min(0).max(10000).optional(), isActive: z.boolean().optional() })
  .strict();

const adminId = async (tx: Tx, req: Request) => {
  const user = await tx.user.findUnique({
    where: { email: req.user?.email ?? '' },
    select: { id: true, assignedRole: { select: { role: true } } },
  });
  if (!user?.assignedRole.some(r => r.role === 'ADMIN')) {throw new AppError('Admin access required.', 403);}
  return user.id;
};

const uniqueSlug = async (tx: Tx, value: string, exceptId?: string) => {
  const base = slugifyCategory(value);
  for (let i = 0; i < 50; i++) {
    const slug = i === 0 ? base : `${base}-${i + 1}`;
    if (!(await tx.productCategory.findFirst({ where: { slug, ...(exceptId ? { id: { not: exceptId } } : {}) } }))) {
      return slug;
    }
  }
  throw new AppError('Choose a different category name.', 409);
};

const withCounts = async (tx: Tx) => {
  const [rows, counts] = await Promise.all([
    tx.productCategory.findMany({ orderBy: [{ position: 'asc' }, { name: 'asc' }] }),
    tx.product.groupBy({ by: ['category'], _count: { _all: true } }),
  ]);
  return rows.map(row => ({
    ...row,
    productCount: counts.find(c => c.category.toLowerCase() === row.name.toLowerCase())?._count._all ?? 0,
  }));
};

const handle = (message: string, work: (req: Request) => Promise<unknown>) =>
  catchAsync(async (req, res) => {
    ResponseHandler.ok(res, message, await work(req));
  });

const router = express.Router({ caseSensitive: true });

router.get(
  '/admin/categories',
  requireAdmin,
  handle('Categories loaded.', req =>
    transaction(async tx => {
      await adminId(tx, req);
      return withCounts(tx);
    })
  )
);
router.post(
  '/admin/categories',
  requireAdmin,
  handle('Category added.', req => {
    const input = createSchema.parse(req.body ?? {});
    return transaction(async tx => {
      const userId = await adminId(tx, req);
      if (await tx.productCategory.findFirst({ where: { name: { equals: input.name, mode: 'insensitive' } } })) {
        throw new AppError('A category with this name already exists.', 409);
      }
      const last = await tx.productCategory.aggregate({ _max: { position: true } });
      const row = await tx.productCategory.create({
        data: { name: input.name, slug: await uniqueSlug(tx, input.name), position: input.position ?? (last._max.position ?? 0) + 1 },
      });
      await tx.auditLog.create({
        data: { userId, action: 'PRODUCT_CATEGORY_CREATED', entityType: 'PRODUCT_CATEGORY', entityId: row.id, changesAfter: { name: row.name } },
      });
      return row;
    });
  })
);
router.patch(
  '/admin/categories/:categoryId',
  requireAdmin,
  handle('Category saved.', req => {
    const input = updateSchema.parse(req.body ?? {});
    return transaction(async tx => {
      const userId = await adminId(tx, req);
      const id = String(req.params.categoryId);
      const before = await tx.productCategory.findUnique({ where: { id } });
      if (!before) {throw new AppError('Category not found.', 404);}
      if (input.name && input.name.toLowerCase() !== before.name.toLowerCase()) {
        if (await tx.productCategory.findFirst({ where: { name: { equals: input.name, mode: 'insensitive' }, id: { not: id } } })) {
          throw new AppError('A category with this name already exists.', 409);
        }
      }
      const row = await tx.productCategory.update({
        where: { id },
        data: {
          ...input,
          ...(input.name && input.name !== before.name ? { slug: await uniqueSlug(tx, input.name, id) } : {}),
        },
      });
      if (input.name && input.name !== before.name) {
        await tx.product.updateMany({ where: { category: { equals: before.name, mode: 'insensitive' } }, data: { category: input.name } });
      }
      await tx.auditLog.create({
        data: {
          userId, action: 'PRODUCT_CATEGORY_UPDATED', entityType: 'PRODUCT_CATEGORY', entityId: id,
          changesBefore: { name: before.name, isActive: before.isActive, position: before.position },
          changesAfter: { name: row.name, isActive: row.isActive, position: row.position },
        },
      });
      return row;
    });
  })
);

export const productCategoryRoutes = router;
