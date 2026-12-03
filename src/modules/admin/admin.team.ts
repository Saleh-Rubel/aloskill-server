/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * Admin → Team: which parts of the admin panel each admin can use.
 * An admin with no admin_access row has full access (that keeps every
 * existing admin working). Only full-access admins can change this, and
 * nobody can restrict their own account, so the panel can't be locked out.
 */
import { type Request } from 'express';
import { z } from 'zod';
import { executeDbOperation } from '../../config/database.js';
import {
  ADMIN_PERMISSIONS,
  type AdminPermission,
  clearAdminAccessCache,
  loadAdminAccess,
} from '../../middleware/adminPermissions.js';
import { AppError } from '../../middleware/errorHandler.js';
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { requireAdmin } from './admin.service.js';

const permissionKeys = Object.keys(ADMIN_PERMISSIONS) as [AdminPermission, ...AdminPermission[]];

const UpdateAccessSchema = z.object({
  fullAccess: z.boolean(),
  permissions: z.array(z.enum(permissionKeys)).max(permissionKeys.length).default([]),
});

const catalog = () => permissionKeys.map(key => ({ key, label: ADMIN_PERMISSIONS[key] }));

const actor = (req: Request) => (req as unknown as { user?: { id?: string; email?: string } }).user ?? {};

const assertFullAccess = async (req: Request) => {
  const { permissions } = await loadAdminAccess(actor(req));
  if (permissions !== null) {
    throw new AppError('Only admins with full access can manage the admin team.', 403);
  }
};

const myAccess = catchAsync(async (req, res) => {
  const { permissions } = await loadAdminAccess(actor(req));
  ResponseHandler.ok(res, 'Admin access retrieved', {
    fullAccess: permissions === null,
    permissions: permissions ?? permissionKeys,
    catalog: catalog(),
  });
});

const list = catchAsync(async (req, res) => {
  await assertFullAccess(req);
  const { userId: myId } = await loadAdminAccess(actor(req));
  const admins = await executeDbOperation(prisma =>
    prisma.user.findMany({
      where: { deletedAt: null, assignedRole: { some: { role: 'ADMIN' } } },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        email: true,
        avatarUrl: true,
        status: true,
        studentProfile: { select: { displayName: true } },
        instructorProfile: { select: { displayName: true } },
        adminAccess: { select: { permissions: true, updatedAt: true } },
      },
    })
  );
  ResponseHandler.ok(res, 'Admin team retrieved', {
    catalog: catalog(),
    admins: admins.map(a => ({
      id: a.id,
      email: a.email,
      avatarUrl: a.avatarUrl,
      status: a.status,
      isYou: a.id === myId,
      name: a.instructorProfile?.displayName ?? a.studentProfile?.displayName ?? a.email,
      fullAccess: !a.adminAccess,
      permissions: a.adminAccess?.permissions ?? permissionKeys,
      updatedAt: a.adminAccess?.updatedAt ?? null,
    })),
  });
});

const update = catchAsync(async (req, res) => {
  await assertFullAccess(req);
  const userId = z.string().uuid().parse(req.params.userId);
  const body = UpdateAccessSchema.parse(req.body);
  const permissions = [...new Set(body.permissions)];

  const result = await executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      const me = await requireAdmin(tx, actor(req).email);
      if (me.id === userId) {
        throw new AppError('You cannot change your own admin access. Ask another full-access admin.', 400);
      }
      const target = await tx.user.findFirst({
        where: { id: userId, deletedAt: null, assignedRole: { some: { role: 'ADMIN' } } },
        select: { id: true, adminAccess: { select: { permissions: true } } },
      });
      if (!target) {throw new AppError('Admin not found.', 404);}

      if (body.fullAccess) {
        await tx.adminAccess.deleteMany({ where: { userId } });
      } else {
        await tx.adminAccess.upsert({
          where: { userId },
          create: { userId, permissions, updatedById: me.id },
          update: { permissions, updatedById: me.id },
        });
      }
      await tx.auditLog.create({
        data: {
          userId: me.id,
          action: 'ADMIN_ACCESS_UPDATED',
          entityType: 'USER',
          entityId: userId,
          changesBefore: { fullAccess: !target.adminAccess, permissions: target.adminAccess?.permissions ?? null },
          changesAfter: { fullAccess: body.fullAccess, permissions: body.fullAccess ? null : permissions },
        },
      });
      return { userId, fullAccess: body.fullAccess, permissions: body.fullAccess ? permissionKeys : permissions };
    })
  );
  clearAdminAccessCache();
  ResponseHandler.ok(res, 'Admin access updated', result);
});

export const adminTeamController = { myAccess, list, update };
