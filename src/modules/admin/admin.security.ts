
/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * Admin → Security: read the audit trail and device sessions the server
 * already records, and let an admin end sessions.
 */
import { type Request } from 'express';
import { z } from 'zod';
import { executeDbOperation } from '../../config/database.js';
import type { Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { requireAdmin } from './admin.service.js';

const page = z.coerce.number().int().min(1).max(100000).default(1);
const limit = z.coerce.number().int().min(1).max(100).default(20);
const isoDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional();

export const AuditLogQuerySchema = z.object({
  page,
  limit,
  action: z.string().trim().max(80).optional(),
  entityType: z.string().trim().max(80).optional(),
  search: z.string().trim().max(200).optional(),
  from: isoDate,
  to: isoDate,
});

export const SessionQuerySchema = z.object({
  page,
  limit,
  status: z.enum(['active', 'suspicious', 'compromised', 'all']).default('active'),
  search: z.string().trim().max(200).optional(),
});

const RevokeSchema = z.object({ reason: z.string().trim().max(300).optional() });
const uuid = z.string().uuid();

const userSummary = {
  select: {
    id: true,
    email: true,
    avatarUrl: true,
    studentProfile: { select: { displayName: true } },
    instructorProfile: { select: { displayName: true } },
    assignedRole: { select: { role: true } },
  },
} as const;

type UserSummary = {
  id: string;
  email: string;
  avatarUrl: string | null;
  studentProfile: { displayName: string | null } | null;
  instructorProfile: { displayName: string | null } | null;
  assignedRole: { role: string }[];
};

const formatUser = (user: UserSummary | null) =>
  user && {
    id: user.id,
    email: user.email,
    avatarUrl: user.avatarUrl,
    name: user.instructorProfile?.displayName ?? user.studentProfile?.displayName ?? user.email,
    roles: user.assignedRole.map(r => r.role),
  };

const dayStart = (value: string) => new Date(`${value}T00:00:00.000Z`);
const dayEnd = (value: string) => new Date(`${value}T23:59:59.999Z`);

const userSearch = (search?: string): Prisma.UserWhereInput | undefined =>
  search
    ? {
        OR: [
          { email: { contains: search, mode: 'insensitive' } },
          { studentProfile: { is: { displayName: { contains: search, mode: 'insensitive' } } } },
          { instructorProfile: { is: { displayName: { contains: search, mode: 'insensitive' } } } },
        ],
      }
    : undefined;

const listAuditLogs = (req: Request) =>
  executeDbOperation(async prisma => {
    await requireAdmin(prisma, req.user.email);
    const q = AuditLogQuerySchema.parse(req.query);
    const where: Prisma.AuditLogWhereInput = {
      ...(q.action ? { action: q.action } : {}),
      ...(q.entityType ? { entityType: q.entityType } : {}),
      ...(q.search ? { user: userSearch(q.search) } : {}),
      ...(q.from || q.to
        ? { timestamp: { ...(q.from ? { gte: dayStart(q.from) } : {}), ...(q.to ? { lte: dayEnd(q.to) } : {}) } }
        : {}),
    };
    const [items, total, actions] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        orderBy: { timestamp: 'desc' },
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        select: {
          id: true,
          action: true,
          entityType: true,
          entityId: true,
          ipAddress: true,
          userAgent: true,
          timestamp: true,
          changesBefore: true,
          changesAfter: true,
          user: userSummary,
        },
      }),
      prisma.auditLog.count({ where }),
      prisma.auditLog.groupBy({ by: ['action'], orderBy: { action: 'asc' } }),
    ]);
    return {
      items: items.map(item => ({ ...item, user: formatUser(item.user as UserSummary) })),
      actions: actions.map(a => a.action),
      pagination: { page: q.page, limit: q.limit, total, hasMore: q.page * q.limit < total },
    };
  }, 'Admin List Audit Logs');

const sessionStatusWhere = (status: z.infer<typeof SessionQuerySchema>['status']): Prisma.UserSessionWhereInput => {
  if (status === 'active') {return { isActive: true, expiresAt: { gt: new Date() } };}
  if (status === 'suspicious') {return { suspicious: true };}
  if (status === 'compromised') {return { isCompromised: true };}
  return {};
};

const listSessions = (req: Request) =>
  executeDbOperation(async prisma => {
    await requireAdmin(prisma, req.user.email);
    const q = SessionQuerySchema.parse(req.query);
    const where: Prisma.UserSessionWhereInput = {
      ...sessionStatusWhere(q.status),
      ...(q.search ? { user: userSearch(q.search) } : {}),
    };
    const [items, total] = await Promise.all([
      prisma.userSession.findMany({
        where,
        orderBy: { lastActivity: 'desc' },
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        select: {
          id: true,
          deviceType: true,
          browser: true,
          os: true,
          ipAddress: true,
          country: true,
          city: true,
          isActive: true,
          suspicious: true,
          isCompromised: true,
          lastActivity: true,
          createdAt: true,
          expiresAt: true,
          user: userSummary,
        },
      }),
      prisma.userSession.count({ where }),
    ]);
    return {
      items: items.map(item => ({ ...item, user: formatUser(item.user as UserSummary) })),
      pagination: { page: q.page, limit: q.limit, total, hasMore: q.page * q.limit < total },
    };
  }, 'Admin List Sessions');

const securitySummary = (req: Request) =>
  executeDbOperation(async prisma => {
    await requireAdmin(prisma, req.user.email);
    const now = new Date();
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const [activeSessions, suspiciousSessions, compromisedSessions, auditEvents24h, securityEvents24h] =
      await Promise.all([
        prisma.userSession.count({ where: { isActive: true, expiresAt: { gt: now } } }),
        prisma.userSession.count({ where: { suspicious: true, isActive: true } }),
        prisma.userSession.count({ where: { isCompromised: true } }),
        prisma.auditLog.count({ where: { timestamp: { gte: dayAgo } } }),
        prisma.auditLog.count({ where: { timestamp: { gte: dayAgo }, action: { startsWith: 'VIDEO_SECURITY' } } }),
      ]);
    return { activeSessions, suspiciousSessions, compromisedSessions, auditEvents24h, securityEvents24h };
  }, 'Admin Security Summary');

export const endSessions = async (
  tx: Prisma.TransactionClient,
  where: Prisma.UserSessionWhereInput
): Promise<number> => {
  const sessions = await tx.userSession.findMany({ where: { ...where, isActive: true }, select: { id: true } });
  const ids = sessions.map(s => s.id);
  if (ids.length === 0) {return 0;}
  const now = new Date();
  await tx.refreshToken.updateMany({
    where: { sessionId: { in: ids }, revoked: false },
    data: { revoked: true, revokedAt: now },
  });
  await tx.userSession.updateMany({
    where: { id: { in: ids } },
    data: { isActive: false, expiresAt: now },
  });
  return ids.length;
};

const revokeSession = (req: Request) =>
  executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const admin = await requireAdmin(tx, req.user.email);
        const sessionId = uuid.parse(req.params.sessionId);
        const { reason } = RevokeSchema.parse(req.body ?? {});
        const session = await tx.userSession.findUnique({ where: { id: sessionId }, select: { id: true, userId: true } });
        if (!session) {throw new AppError('Session not found.', 404);}
        const ended = await endSessions(tx, { id: session.id });
        await tx.auditLog.create({
          data: {
            userId: admin.id,
            action: 'ADMIN_SESSION_REVOKED',
            entityType: 'USER_SESSION',
            entityId: session.id,
            changesAfter: { targetUserId: session.userId, reason: reason ?? null },
          },
        });
        return { ended };
      }),
    'Admin Revoke Session'
  );

const revokeUserSessions = (req: Request) =>
  executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const admin = await requireAdmin(tx, req.user.email);
        const userId = uuid.parse(req.params.userId);
        const { reason } = RevokeSchema.parse(req.body ?? {});
        const ended = await endSessions(tx, { userId });
        await tx.auditLog.create({
          data: {
            userId: admin.id,
            action: 'ADMIN_USER_SESSIONS_REVOKED',
            entityType: 'USER',
            entityId: userId,
            changesAfter: { ended, reason: reason ?? null },
          },
        });
        return { ended };
      }),
    'Admin Revoke User Sessions'
  );

const noStore = (res: Parameters<Parameters<typeof catchAsync>[0]>[1]) => res.set('Cache-Control', 'no-store');

export const adminSecurityController = {
  listAuditLogs: catchAsync(async (req, res): Promise<void> => {
    noStore(res);
    ResponseHandler.ok(res, 'Audit logs retrieved', await listAuditLogs(req));
  }),
  listSessions: catchAsync(async (req, res): Promise<void> => {
    noStore(res);
    ResponseHandler.ok(res, 'Sessions retrieved', await listSessions(req));
  }),
  summary: catchAsync(async (req, res): Promise<void> => {
    noStore(res);
    ResponseHandler.ok(res, 'Security summary retrieved', await securitySummary(req));
  }),
  revokeSession: catchAsync(async (req, res): Promise<void> => {
    ResponseHandler.ok(res, 'Session ended', await revokeSession(req));
  }),
  revokeUserSessions: catchAsync(async (req, res): Promise<void> => {
    ResponseHandler.ok(res, 'User sessions ended', await revokeUserSessions(req));
  }),
};
