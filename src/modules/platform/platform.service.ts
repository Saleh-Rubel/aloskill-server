/* eslint-disable require-await */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { createHash } from 'node:crypto';
import { type Request } from 'express';
import { config } from '../../config/env.js';
import { executeDbOperation } from '../../config/database.js';
import { OrderStatus, Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import { realtimeService } from '../../realtime/realtime.service.js';
import { AnalyticsQuerySchema, BroadcastSchema, PAGE_SLUG, PageSchema, ViewSchema } from './platform.validation.js';

const requireAdminUser = async (tx: Prisma.TransactionClient, email: string | undefined) => {
  const user = email
    ? await tx.user.findUnique({
        where: { email, deletedAt: null, status: 'ACTIVE' },
        select: { id: true, assignedRole: { select: { role: true } } },
      })
    : null;
  if (!user?.assignedRole.some(r => ['ADMIN', 'SUPERADMIN'].includes(String(r.role)))) {
    throw new AppError('Admin access required.', 403);
  }
  return user;
};

// ─── Broadcasts ──────────────────────────────────────────────────────────

const audienceWhere = (audience: 'ALL' | 'STUDENTS' | 'INSTRUCTORS'): Prisma.UserWhereInput => ({
  deletedAt: null,
  status: 'ACTIVE',
  ...(audience === 'STUDENTS' ? { assignedRole: { some: { role: 'STUDENT' } } } : {}),
  ...(audience === 'INSTRUCTORS' ? { assignedRole: { some: { role: 'INSTRUCTOR' } } } : {}),
});

const BATCH = 1000;

/**
 * Sends an in-app notification to everyone in the audience, in batches so a
 * large user base does not build one huge insert.
 */
const sendBroadcast = async (req: Request) => {
  const input = BroadcastSchema.parse(req.body ?? {});
  return executeDbOperation(async prisma => {
    const admin = await requireAdminUser(prisma, req.user?.email);
    const recent = await prisma.broadcast.count({
      where: { sentById: admin.id, createdAt: { gt: new Date(Date.now() - 10 * 60 * 1000) } },
    });
    if (recent >= 5) {throw new AppError('You sent 5 broadcasts in the last 10 minutes. Wait a little before sending more.', 429);}
    const broadcast = await prisma.broadcast.create({
      data: { title: input.title, message: input.message, actionUrl: input.actionUrl ?? null, audience: input.audience, sentById: admin.id },
    });
    let cursor: string | undefined;
    let sent = 0;
    for (;;) {
      const users = await prisma.user.findMany({
        where: audienceWhere(input.audience),
        select: { id: true },
        orderBy: { id: 'asc' },
        take: BATCH,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      if (!users.length) {break;}
      await prisma.notification.createMany({
        data: users.map(u => ({
          userId: u.id,
          type: 'SYSTEM_ALERT' as const,
          title: input.title,
          message: input.message,
          actorId: admin.id,
          entityType: 'BROADCAST',
          entityId: broadcast.id,
          actionUrl: input.actionUrl ?? null,
        })),
      });
      realtimeService.emitToUsers(
        users.map(u => u.id),
        'notification:new',
        { title: input.title, message: input.message, entityType: 'BROADCAST', entityId: broadcast.id, actionUrl: input.actionUrl ?? null }
      );
      sent += users.length;
      cursor = users[users.length - 1].id;
      if (users.length < BATCH) {break;}
    }
    const saved = await prisma.broadcast.update({ where: { id: broadcast.id }, data: { recipientCount: sent } });
    await prisma.auditLog.create({
      data: {
        userId: admin.id,
        action: 'BROADCAST_SENT',
        entityType: 'BROADCAST',
        entityId: broadcast.id,
        changesAfter: { title: input.title, audience: input.audience, recipients: sent },
      },
    });
    return { ...saved, readCount: 0 };
  }, 'Send broadcast');
};

const listBroadcasts = async (req: Request) =>
  executeDbOperation(async prisma => {
    await requireAdminUser(prisma, req.user?.email);
    const rows = await prisma.broadcast.findMany({ orderBy: { createdAt: 'desc' }, take: 50 });
    const reads = rows.length
      ? await prisma.notification.groupBy({
          by: ['entityId'],
          where: { entityType: 'BROADCAST', entityId: { in: rows.map(r => r.id) }, isRead: true },
          _count: { _all: true },
        })
      : [];
    return rows.map(r => ({ ...r, readCount: reads.find(x => x.entityId === r.id)?._count._all ?? 0 }));
  }, 'List broadcasts');

const audienceSizes = async (req: Request) =>
  executeDbOperation(async prisma => {
    await requireAdminUser(prisma, req.user?.email);
    const [all, students, instructors] = await Promise.all([
      prisma.user.count({ where: audienceWhere('ALL') }),
      prisma.user.count({ where: audienceWhere('STUDENTS') }),
      prisma.user.count({ where: audienceWhere('INSTRUCTORS') }),
    ]);
    return { ALL: all, STUDENTS: students, INSTRUCTORS: instructors };
  }, 'Broadcast audience sizes');

// ─── Content pages ───────────────────────────────────────────────────────

const slugParam = (req: Request) => {
  const slug = String(req.params.slug ?? '').toLowerCase();
  if (!PAGE_SLUG.test(slug) || slug.length > 80) {throw new AppError('Page not found.', 404);}
  return slug;
};

const getPublishedPage = async (req: Request) => {
  const slug = slugParam(req);
  return executeDbOperation(async prisma => {
    const page = await prisma.contentPage.findUnique({ where: { slug } });
    if (!page?.isPublished) {throw new AppError('Page not found.', 404);}
    return { slug: page.slug, title: page.title, body: page.body, metaDescription: page.metaDescription, updatedAt: page.updatedAt };
  }, 'Get content page');
};

const listPages = async (req: Request) =>
  executeDbOperation(async prisma => {
    await requireAdminUser(prisma, req.user?.email);
    return prisma.contentPage.findMany({ orderBy: { slug: 'asc' } });
  }, 'List content pages');

const savePage = async (req: Request) => {
  const slug = slugParam(req);
  const input = PageSchema.parse(req.body ?? {});
  return executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const admin = await requireAdminUser(tx, req.user?.email);
        const before = await tx.contentPage.findUnique({ where: { slug } });
        const data = {
          title: input.title,
          body: input.body,
          metaDescription: input.metaDescription ?? null,
          isPublished: input.isPublished,
          updatedById: admin.id,
        };
        const saved = await tx.contentPage.upsert({ where: { slug }, create: { slug, ...data }, update: data });
        await tx.auditLog.create({
          data: {
            userId: admin.id,
            action: before ? 'CONTENT_PAGE_UPDATED' : 'CONTENT_PAGE_CREATED',
            entityType: 'CONTENT_PAGE',
            entityId: saved.id,
            changesBefore: before ? { title: before.title, isPublished: before.isPublished, length: before.body.length } : undefined,
            changesAfter: { slug, title: saved.title, isPublished: saved.isPublished, length: saved.body.length },
          },
        });
        return saved;
      }),
    'Save content page'
  );
};

const deletePage = async (req: Request) => {
  const slug = slugParam(req);
  return executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const admin = await requireAdminUser(tx, req.user?.email);
        const page = await tx.contentPage.findUnique({ where: { slug } });
        if (!page) {throw new AppError('Page not found.', 404);}
        await tx.contentPage.delete({ where: { slug } });
        await tx.auditLog.create({
          data: {
            userId: admin.id,
            action: 'CONTENT_PAGE_DELETED',
            entityType: 'CONTENT_PAGE',
            entityId: page.id,
            changesBefore: { slug, title: page.title, body: page.body },
          },
        });
        return { slug };
      }),
    'Delete content page'
  );
};

// ─── Views and analytics ─────────────────────────────────────────────────

/** Hashed so raw IP addresses are never stored. */
const visitorKey = (req: Request) =>
  createHash('sha256')
    .update(`${config.COOKIE_SECRET}:${req.ip ?? ''}:${req.get('user-agent') ?? ''}`)
    .digest('hex')
    .slice(0, 32);

/** Records a page view, at most once per visitor and item every 30 minutes. */
const recordView = async (req: Request) => {
  const input = ViewSchema.parse(req.body ?? {});
  const viewerId = typeof req.user?.id === 'string' ? req.user.id : null;
  const key = visitorKey(req);
  return executeDbOperation(async prisma => {
    const exists =
      input.entityType === 'COURSE'
        ? await prisma.course.count({ where: { id: input.entityId, deletedAt: null } })
        : input.entityType === 'BOOK'
          ? await prisma.book.count({ where: { id: input.entityId, deletedAt: null } })
          : await prisma.instructorProfile.count({ where: { id: input.entityId, deletedAt: null } });
    if (!exists) {return { recorded: false };}
    const recent = await prisma.viewLog.findFirst({
      where: {
        entityId: input.entityId,
        entityType: input.entityType,
        viewedAt: { gt: new Date(Date.now() - 30 * 60 * 1000) },
        OR: [{ ipAddress: key }, ...(viewerId ? [{ viewerId }] : [])],
      },
      select: { id: true },
    });
    if (recent) {return { recorded: false };}
    await prisma.viewLog.create({ data: { entityId: input.entityId, entityType: input.entityType, viewerId, ipAddress: key } });
    return { recorded: true };
  }, 'Record view');
};

const SOLD: OrderStatus[] = [
  OrderStatus.PAID,
  OrderStatus.CONFIRMED,
  OrderStatus.PROCESSING,
  OrderStatus.SHIPPED,
  OrderStatus.OUT_FOR_DELIVERY,
  OrderStatus.DELIVERED,
];

type DayRow = { day: Date; value: number | bigint | Prisma.Decimal | null };

/** Bucket by calendar day in Bangladesh time. */
const daily = (rows: DayRow[]) =>
  rows.map(r => ({ day: r.day.toISOString().slice(0, 10), value: Number(r.value ?? 0) }));

const analytics = async (req: Request) => {
  const { days } = AnalyticsQuerySchema.parse(req.query);
  return executeDbOperation(async prisma => {
    await requireAdminUser(prisma, req.user?.email);
    const now = new Date();
    const from = new Date(now.getTime() - days * 86_400_000);
    const prevFrom = new Date(from.getTime() - days * 86_400_000);
    const sold = Prisma.join(SOLD.map(s => Prisma.sql`${s}::"OrderStatus"`));
    const localDay = (col: string) => Prisma.raw(`date_trunc('day', ("${col}" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')`);

    const totals = async (start: Date, end: Date) => {
      const [revenue, orders, users, enrollments, views] = await Promise.all([
        prisma.order.aggregate({ where: { status: { in: SOLD }, createdAt: { gte: start, lt: end } }, _sum: { totalAmount: true } }),
        prisma.order.count({ where: { status: { in: SOLD }, createdAt: { gte: start, lt: end } } }),
        prisma.user.count({ where: { createdAt: { gte: start, lt: end }, deletedAt: null } }),
        prisma.enrollment.count({ where: { startedAt: { gte: start, lt: end }, deletedAt: null } }),
        prisma.viewLog.count({ where: { viewedAt: { gte: start, lt: end } } }),
      ]);
      return { revenue: Number(revenue._sum.totalAmount ?? 0), orders, newUsers: users, enrollments, views };
    };

    const [current, previous, revenueByDay, signupsByDay, viewsByDay, topViewed, topEnrolled, viewsByType] = await Promise.all([
      totals(from, now),
      totals(prevFrom, from),
      prisma.$queryRaw<DayRow[]>`SELECT ${localDay('createdAt')} AS day, SUM("totalAmount") AS value FROM orders WHERE status IN (${sold}) AND "createdAt" >= ${from} GROUP BY 1 ORDER BY 1`,
      prisma.$queryRaw<DayRow[]>`SELECT ${localDay('createdAt')} AS day, COUNT(*) AS value FROM users WHERE "createdAt" >= ${from} AND "deletedAt" IS NULL GROUP BY 1 ORDER BY 1`,
      prisma.$queryRaw<DayRow[]>`SELECT ${localDay('viewedAt')} AS day, COUNT(*) AS value FROM view_logs WHERE "viewedAt" >= ${from} GROUP BY 1 ORDER BY 1`,
      prisma.viewLog.groupBy({
        by: ['entityId'],
        where: { entityType: 'COURSE', viewedAt: { gte: from } },
        _count: { _all: true },
        orderBy: { _count: { entityId: 'desc' } },
        take: 10,
      }),
      prisma.enrollment.groupBy({
        by: ['courseId'],
        where: { startedAt: { gte: from }, deletedAt: null },
        _count: { _all: true },
        orderBy: { _count: { courseId: 'desc' } },
        take: 10,
      }),
      prisma.viewLog.groupBy({ by: ['entityType'], where: { viewedAt: { gte: from } }, _count: { _all: true } }),
    ]);

    const courseIds = [...new Set([...topViewed.map(v => v.entityId), ...topEnrolled.map(e => e.courseId)])];
    const courses = await prisma.course.findMany({ where: { id: { in: courseIds } }, select: { id: true, title: true } });
    const title = (id: string) => courses.find(c => c.id === id)?.title ?? 'Deleted course';
    const enrolledById = new Map(topEnrolled.map(e => [e.courseId, e._count._all]));
    const viewedById = new Map(topViewed.map(v => [v.entityId, v._count._all]));

    return {
      days,
      timezone: 'Asia/Dhaka',
      current,
      previous,
      series: { revenue: daily(revenueByDay), signups: daily(signupsByDay), views: daily(viewsByDay) },
      viewsByType: Object.fromEntries(viewsByType.map(v => [v.entityType, v._count._all])),
      topViewedCourses: topViewed.map(v => ({
        id: v.entityId,
        title: title(v.entityId),
        views: v._count._all,
        enrollments: enrolledById.get(v.entityId) ?? 0,
      })),
      topEnrolledCourses: topEnrolled.map(e => ({
        id: e.courseId,
        title: title(e.courseId),
        enrollments: e._count._all,
        views: viewedById.get(e.courseId) ?? 0,
      })),
    };
  }, 'Admin analytics');
};

export const platformService = {
  sendBroadcast,
  listBroadcasts,
  audienceSizes,
  getPublishedPage,
  listPages,
  savePage,
  deletePage,
  recordView,
  analytics,
};
