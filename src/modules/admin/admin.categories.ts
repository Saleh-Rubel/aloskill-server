/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * Admin → Courses → Categories.
 *
 * Manages the course `categories` table. The same list feeds the course
 * builder, the course filters and the "Proposed Course Category" dropdown on
 * the Become an Instructor form (top-level categories only), so a category
 * added here shows up in all of them on the next page load.
 */
import { type Request } from 'express';
import { z } from 'zod';
import { executeDbOperation } from '../../config/database.js';
import { AppError } from '../../middleware/errorHandler.js';
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { requireAdmin } from './admin.service.js';

const NAME_MAX = 80;

const nameSchema = z
  .string()
  .trim()
  .min(2, 'Category name must be at least 2 characters.')
  .max(NAME_MAX, `Category name must be at most ${NAME_MAX} characters.`)
  .regex(/^[^<>]*$/, 'Category name must not contain < or >.');

const CreateCategorySchema = z.object({
  name: nameSchema,
  parentId: z.uuid().nullable().optional(),
});

const UpdateCategorySchema = z.object({
  name: nameSchema.optional(),
  parentId: z.uuid().nullable().optional(),
});

const actor = (req: Request) => (req as unknown as { user?: { email?: string } }).user ?? {};

/** URL slug from a name; keeps Bengali and other non-Latin letters. */
export const slugifyCategory = (name: string) =>
  name
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100) || 'category';

type DatabaseClient = Parameters<Parameters<typeof executeDbOperation>[0]>[0];
type TransactionArgument = Parameters<DatabaseClient['$transaction']>[0];
type Tx = TransactionArgument extends (tx: infer T) => unknown ? T : never;

const uniqueSlug = async (tx: Tx, name: string, excludeId?: string) => {
  const base = slugifyCategory(name);
  for (let i = 0; i < 50; i++) {
    const slug = i === 0 ? base : `${base}-${i + 1}`;
    const taken = await tx.category.findFirst({
      where: { slug, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true },
    });
    if (!taken) {return slug;}
  }
  throw new AppError('Could not create a unique link for this category. Try another name.', 409);
};

const assertNameFree = async (tx: Tx, name: string, excludeId?: string) => {
  const clash = await tx.category.findFirst({
    where: {
      name: { equals: name, mode: 'insensitive' },
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { id: true },
  });
  if (clash) {throw new AppError(`A category named "${name}" already exists.`, 409);}
};

/** Only one level of nesting: a parent must itself be top-level. */
const assertValidParent = async (tx: Tx, parentId: string, selfId?: string) => {
  if (parentId === selfId) {throw new AppError('A category cannot be its own parent.', 400);}
  const parent = await tx.category.findUnique({ where: { id: parentId }, select: { parentId: true } });
  if (!parent) {throw new AppError('Parent category not found.', 404);}
  if (parent.parentId) {throw new AppError('Sub-categories can only be added under a top-level category.', 400);}
  if (selfId) {
    const children = await tx.category.count({ where: { parentId: selfId } });
    if (children > 0) {
      throw new AppError('This category has sub-categories, so it must stay top-level.', 400);
    }
  }
};

const list = catchAsync(async (_req, res) => {
  const rows = await executeDbOperation(
    prisma =>
      prisma.category.findMany({
        select: {
          id: true,
          name: true,
          slug: true,
          parentId: true,
          _count: { select: { courses: { where: { deletedAt: null } }, children: true } },
        },
        orderBy: { name: 'asc' },
      }),
    'List course categories'
  );
  res.set('Cache-Control', 'no-store');
  ResponseHandler.ok(
    res,
    'Course categories retrieved',
    rows.map(row => ({
      id: row.id,
      name: row.name,
      slug: row.slug,
      parentId: row.parentId,
      courseCount: row._count.courses,
      childCount: row._count.children,
    }))
  );
});

const create = catchAsync(async (req, res) => {
  const body = CreateCategorySchema.parse(req.body);
  const created = await executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const me = await requireAdmin(tx, actor(req).email);
        await assertNameFree(tx, body.name);
        if (body.parentId) {await assertValidParent(tx, body.parentId);}
        const category = await tx.category.create({
          data: { name: body.name, slug: await uniqueSlug(tx, body.name), parentId: body.parentId ?? null },
          select: { id: true, name: true, slug: true, parentId: true },
        });
        await tx.auditLog.create({
          data: {
            userId: me.id,
            action: 'COURSE_CATEGORY_CREATED',
            entityType: 'CATEGORY',
            entityId: category.id,
            changesAfter: category,
          },
        });
        return category;
      }),
    'Create course category'
  );
  ResponseHandler.created(res, 'Category created', created);
});

const update = catchAsync(async (req, res) => {
  const id = z.uuid().parse(req.params.categoryId);
  const body = UpdateCategorySchema.parse(req.body);
  const updated = await executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const me = await requireAdmin(tx, actor(req).email);
        const existing = await tx.category.findUnique({
          where: { id },
          select: { id: true, name: true, slug: true, parentId: true },
        });
        if (!existing) {throw new AppError('Category not found.', 404);}
        if (body.name !== undefined) {await assertNameFree(tx, body.name, id);}
        if (body.parentId) {await assertValidParent(tx, body.parentId, id);}
        // The slug is kept on rename so existing category links keep working.
        const category = await tx.category.update({
          where: { id },
          data: {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.parentId !== undefined ? { parentId: body.parentId } : {}),
          },
          select: { id: true, name: true, slug: true, parentId: true },
        });
        await tx.auditLog.create({
          data: {
            userId: me.id,
            action: 'COURSE_CATEGORY_UPDATED',
            entityType: 'CATEGORY',
            entityId: id,
            changesBefore: existing,
            changesAfter: category,
          },
        });
        return category;
      }),
    'Update course category'
  );
  ResponseHandler.ok(res, 'Category updated', updated);
});

const remove = catchAsync(async (req, res) => {
  const id = z.uuid().parse(req.params.categoryId);
  await executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const me = await requireAdmin(tx, actor(req).email);
        const existing = await tx.category.findUnique({
          where: { id },
          select: {
            id: true,
            name: true,
            slug: true,
            parentId: true,
            _count: { select: { courses: true, children: true } },
          },
        });
        if (!existing) {throw new AppError('Category not found.', 404);}
        if (existing._count.children > 0) {
          throw new AppError('Delete or move its sub-categories first.', 409);
        }
        // Courses keep their category; deleting would leave them uncategorised.
        if (existing._count.courses > 0) {
          throw new AppError(
            `${existing._count.courses} course(s) use this category. Move them to another category first, or rename this one instead.`,
            409
          );
        }
        await tx.category.delete({ where: { id } });
        await tx.auditLog.create({
          data: {
            userId: me.id,
            action: 'COURSE_CATEGORY_DELETED',
            entityType: 'CATEGORY',
            entityId: id,
            changesBefore: { id: existing.id, name: existing.name, slug: existing.slug, parentId: existing.parentId },
          },
        });
      }),
    'Delete course category'
  );
  ResponseHandler.ok(res, 'Category deleted');
});

export const adminCategoriesController = { list, create, update, remove };
