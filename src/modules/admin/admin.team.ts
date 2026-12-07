/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * Admin → Team: which parts of the admin panel each admin can use.
 * An admin with no admin_access row has full access (that keeps every
 * existing admin working). Only full-access admins can change this, and
 * nobody can restrict their own account, so the panel can't be locked out.
 */
import crypto from 'crypto';
import { type Request } from 'express';
import { z } from 'zod';
import { executeDbOperation } from '../../config/database.js';
import { MailService } from '../../emails/mailService.js';
import resetPasswordTemplate from '../../emails/templates/resetPassword.js';
import { hash, verifyHash } from '../../utils/hashing.js';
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

const AddAdminSchema = z.object({
  email: z.email('Enter a valid email address').max(254),
  // The signed-in admin's own password: a stolen or unattended session alone
  // can't create new admins.
  currentPassword: z.string().min(1, 'Enter your own password to confirm').max(128),
  fullAccess: z.boolean().default(true),
  permissions: z.array(z.enum(permissionKeys)).max(permissionKeys.length).default([]),
});

const INVITE_LINK_TTL_MS = 24 * 60 * 60 * 1000;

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

/**
 * Add an admin by email. An existing account gets the ADMIN role and keeps its
 * password. A new email gets a fresh, verified account and a "set your
 * password" email (valid 24 hours). Full-access admins only, and they must
 * confirm with their own password.
 */
const add = catchAsync(async (req, res) => {
  await assertFullAccess(req);
  const body = AddAdminSchema.parse(req.body);
  const email = body.email.trim().toLowerCase();
  const permissions = [...new Set(body.permissions)];
  if (!body.fullAccess && permissions.length === 0) {
    throw new AppError('Pick at least one area, or give full access.', 400);
  }

  const me = await executeDbOperation(prisma =>
    prisma.user.findFirst({
      where: { email: actor(req).email ?? '', deletedAt: null },
      select: { id: true, password: true },
    })
  );
  if (!me?.password || !(await verifyHash(body.currentPassword, me.password))) {
    throw new AppError('Your password is not correct.', 400);
  }

  const inviteToken = crypto.randomBytes(48).toString('hex');
  const result = await executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      const admin = await requireAdmin(tx, actor(req).email);
      const existing = await tx.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
        include: { assignedRole: true },
      });

      let userId: string;
      let created = false;
      if (existing) {
        if (existing.deletedAt) {throw new AppError('This email belongs to a deleted account.', 409);}
        if (existing.status === 'SUSPENDED') {throw new AppError('This account is suspended. Reactivate it first.', 409);}
        if (existing.assignedRole.some(role => role.role === 'ADMIN')) {
          throw new AppError('This person is already an admin.', 409);
        }
        await tx.userRoleAssignment.create({ data: { userId: existing.id, role: 'ADMIN', grantedById: admin.id } });
        userId = existing.id;
      } else {
        const user = await tx.user.create({
          data: {
            email,
            // Nobody knows this password; the invite email sets a real one.
            password: await hash(crypto.randomBytes(32).toString('hex')),
            isEmailVerified: true,
            status: 'ACTIVE',
            passwordResetTokenHash: inviteToken,
            passwordResetExpires: new Date(Date.now() + INVITE_LINK_TTL_MS),
            assignedRole: { create: { role: 'ADMIN', grantedById: admin.id } },
          },
          select: { id: true },
        });
        userId = user.id;
        created = true;
      }

      if (!body.fullAccess) {
        await tx.adminAccess.create({ data: { userId, permissions, updatedById: admin.id } });
      }
      await tx.auditLog.create({
        data: {
          userId: admin.id,
          action: created ? 'ADMIN_CREATED' : 'ADMIN_ROLE_GRANTED',
          entityType: 'USER',
          entityId: userId,
          changesAfter: { email, fullAccess: body.fullAccess, permissions: body.fullAccess ? null : permissions },
        },
      });
      return { userId, created, hasPassword: !!existing?.password };
    })
  );
  clearAdminAccessCache();

  let inviteEmailSent = false;
  if (result.created) {
    try {
      // Don't hold the request if the mail queue is unreachable.
      await Promise.race([
        MailService.sendEmail(email, 'You have been added as an Aloskill admin', resetPasswordTemplate, {
          name: email,
          resetLink: `${process.env.FRONTEND_URL}/auth/reset-password?id=${result.userId}&token=${inviteToken}`,
        }),
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error('mail timeout')), 8000)),
      ]);
      inviteEmailSent = true;
    } catch {
      inviteEmailSent = false;
    }
  }

  ResponseHandler.created(res, result.created ? 'Admin account created' : 'Admin added', {
    userId: result.userId,
    created: result.created,
    inviteEmailSent,
    // An existing Google-only account has no password for the admin sign-in yet.
    needsPassword: !result.created && !result.hasPassword,
  });
});

export const adminTeamController = { myAccess, list, update, add };
