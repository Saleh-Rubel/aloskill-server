
/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * Admin → Reviews: moderate course and book reviews. Flagged and deleted
 * reviews are already hidden from public pages; after every change the
 * cached ratings on the course, its instructors, or the book are recomputed.
 */
import { type Request } from 'express';
import { Decimal } from '@prisma/client/runtime/client';
import { z } from 'zod';
import { executeDbOperation } from '../../config/database.js';
import type { Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { refreshInstructorCourseRatings } from '../course/course.service.js';
import { requireAdmin } from './admin.service.js';

export const AdminReviewsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  type: z.enum(['all', 'course', 'book']).default('all'),
  status: z.enum(['visible', 'flagged', 'deleted', 'all']).default('all'),
  rating: z.coerce.number().int().min(1).max(5).optional(),
  search: z.string().trim().max(200).optional(),
});

export const AdminReviewActionSchema = z
  .object({
    action: z.enum(['flag', 'unflag', 'delete', 'restore']),
    reason: z.string().trim().max(500).optional(),
  })
  .refine(v => v.action !== 'delete' || (v.reason?.length ?? 0) >= 5, {
    path: ['reason'],
    message: 'Enter a reason of at least 5 characters.',
  });

const statusWhere = (status: z.infer<typeof AdminReviewsQuerySchema>['status']): Prisma.ReviewWhereInput => {
  if (status === 'visible') {return { deletedAt: null, flagged: false };}
  if (status === 'flagged') {return { deletedAt: null, flagged: true };}
  if (status === 'deleted') {return { deletedAt: { not: null } };}
  return {};
};

const listReviews = (req: Request) =>
  executeDbOperation(async prisma => {
    await requireAdmin(prisma, req.user.email);
    const q = AdminReviewsQuerySchema.parse(req.query);
    const where: Prisma.ReviewWhereInput = {
      ...statusWhere(q.status),
      ...(q.type === 'course' ? { courseId: { not: null } } : {}),
      ...(q.type === 'book' ? { bookId: { not: null } } : {}),
      ...(q.rating ? { rating: q.rating } : {}),
      ...(q.search
        ? {
            OR: [
              { body: { contains: q.search, mode: 'insensitive' } },
              { title: { contains: q.search, mode: 'insensitive' } },
              { user: { email: { contains: q.search, mode: 'insensitive' } } },
              { course: { is: { title: { contains: q.search, mode: 'insensitive' } } } },
              { book: { is: { title: { contains: q.search, mode: 'insensitive' } } } },
            ],
          }
        : {}),
    };
    const [items, total, counts] = await Promise.all([
      prisma.review.findMany({
        where,
        orderBy: [{ flagged: 'desc' }, { createdAt: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        select: {
          id: true,
          rating: true,
          title: true,
          body: true,
          flagged: true,
          deletedAt: true,
          createdAt: true,
          course: { select: { id: true, title: true } },
          book: { select: { id: true, title: true } },
          user: {
            select: {
              id: true,
              email: true,
              avatarUrl: true,
              studentProfile: { select: { displayName: true } },
              instructorProfile: { select: { displayName: true } },
            },
          },
        },
      }),
      prisma.review.count({ where }),
      Promise.all([
        prisma.review.count({ where: { deletedAt: null, flagged: false } }),
        prisma.review.count({ where: { deletedAt: null, flagged: true } }),
        prisma.review.count({ where: { deletedAt: { not: null } } }),
        prisma.review.aggregate({ where: { deletedAt: null, flagged: false }, _avg: { rating: true } }),
      ]),
    ]);
    const [visible, flagged, deleted, avg] = counts;
    return {
      items: items.map(r => ({
        id: r.id,
        rating: r.rating,
        title: r.title,
        body: r.body,
        createdAt: r.createdAt,
        status: r.deletedAt ? 'DELETED' : r.flagged ? 'FLAGGED' : 'VISIBLE',
        target: r.course
          ? { type: 'COURSE', id: r.course.id, title: r.course.title }
          : r.book
            ? { type: 'BOOK', id: r.book.id, title: r.book.title }
            : null,
        author: {
          id: r.user.id,
          email: r.user.email,
          avatarUrl: r.user.avatarUrl,
          name: r.user.studentProfile?.displayName ?? r.user.instructorProfile?.displayName ?? r.user.email,
        },
      })),
      summary: {
        visible,
        flagged,
        deleted,
        averageRating: Math.round(Number(avg._avg.rating ?? 0) * 10) / 10,
      },
      pagination: { page: q.page, limit: q.limit, total, hasMore: q.page * q.limit < total },
    };
  }, 'Admin List Reviews');

/** Recomputes the cached ratings that public pages and cards read. */
const refreshRatings = async (
  tx: Prisma.TransactionClient,
  review: { courseId: string | null; bookId: string | null }
): Promise<void> => {
  const where = { deletedAt: null, flagged: false } as const;
  if (review.courseId) {
    const aggregate = await tx.review.aggregate({
      where: { ...where, courseId: review.courseId },
      _avg: { rating: true },
      _count: { _all: true },
    });
    const course = await tx.course.update({
      where: { id: review.courseId },
      data: {
        ratingAverage: Math.round(Number(aggregate._avg.rating ?? 0) * 10) / 10,
        ratingCount: aggregate._count._all,
        reviewCount: aggregate._count._all,
      },
      select: { createdById: true, courseInstructors: { select: { instructorId: true } } },
    });
    await refreshInstructorCourseRatings(tx, [
      course.createdById ?? '',
      ...course.courseInstructors.map(item => item.instructorId),
    ]);
  }
  if (review.bookId) {
    const aggregate = await tx.review.aggregate({
      where: { ...where, bookId: review.bookId },
      _avg: { rating: true },
    });
    const rounded = Math.round(Number(aggregate._avg.rating ?? 0) * 10) / 10;
    await tx.book.update({ where: { id: review.bookId }, data: { ratings: new Decimal(rounded.toFixed(1)) } });
  }
};

const moderateReview = (req: Request) =>
  executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const admin = await requireAdmin(tx, req.user.email);
        const id = z.string().uuid().parse(req.params.reviewId);
        const { action, reason } = AdminReviewActionSchema.parse(req.body ?? {});
        const before = await tx.review.findUnique({
          where: { id },
          select: { id: true, flagged: true, deletedAt: true, courseId: true, bookId: true },
        });
        if (!before) {throw new AppError('Review not found.', 404);}

        const data: Prisma.ReviewUpdateInput =
          action === 'flag'
            ? { flagged: true }
            : action === 'unflag'
              ? { flagged: false }
              : action === 'delete'
                ? { deletedAt: new Date() }
                : { deletedAt: null, flagged: false };
        const after = await tx.review.update({
          where: { id },
          data,
          select: { id: true, flagged: true, deletedAt: true },
        });
        await refreshRatings(tx, before);
        await tx.auditLog.create({
          data: {
            userId: admin.id,
            action: `ADMIN_REVIEW_${action.toUpperCase()}`,
            entityType: 'REVIEW',
            entityId: id,
            changesBefore: { flagged: before.flagged, deletedAt: before.deletedAt?.toISOString() ?? null },
            changesAfter: {
              flagged: after.flagged,
              deletedAt: after.deletedAt?.toISOString() ?? null,
              reason: reason ?? null,
            },
          },
        });
        return { id, status: after.deletedAt ? 'DELETED' : after.flagged ? 'FLAGGED' : 'VISIBLE' };
      }),
    'Admin Moderate Review'
  );

export const adminReviewsController = {
  list: catchAsync(async (req, res): Promise<void> => {
    res.set('Cache-Control', 'no-store');
    ResponseHandler.ok(res, 'Reviews retrieved', await listReviews(req));
  }),
  moderate: catchAsync(async (req, res): Promise<void> => {
    ResponseHandler.ok(res, 'Review updated', await moderateReview(req));
  }),
};
