/* eslint-disable @typescript-eslint/explicit-function-return-type */
import type { NextFunction, Request, Response } from 'express';
import { executeDbOperation } from '../config/database.js';
import { AppError } from './errorHandler.js';

import { ADMIN_PERMISSIONS, permissionForPath } from './adminPermissions.logic.js';

export { ADMIN_PERMISSIONS, permissionForPath, type AdminPermission } from './adminPermissions.logic.js';

/** null = full access. */
type Access = { userId: string; permissions: string[] | null; at: number };
const cache = new Map<string, Access>();
const TTL = 30_000;

export const clearAdminAccessCache = (userId?: string) => {
  if (userId) {cache.delete(userId);}
  else {cache.clear();}
};

export async function loadAdminAccess(user: { id?: string; email?: string }): Promise<{ userId: string; permissions: string[] | null }> {
  const key = user.id ?? user.email ?? '';
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) {return { userId: hit.userId, permissions: hit.permissions };}
  const row = await executeDbOperation(prisma =>
    prisma.user.findFirst({
      where: user.id ? { id: user.id } : { email: user.email ?? '' },
      select: { id: true, adminAccess: { select: { permissions: true } } },
    })
  );
  if (!row) {throw new AppError('Admin access required.', 403);}
  const permissions = row.adminAccess?.permissions ?? null;
  cache.set(key, { userId: row.id, permissions, at: Date.now() });
  return { userId: row.id, permissions };
}

/** Express path of the request with the /api/v1 prefix and query removed. */
const apiPath = (req: Request) => req.originalUrl.split('?')[0].replace(/^\/api\/v\d+/, '').replace(/\/+$/, '') || '/';

/** Runs after the ADMIN role check: limits restricted admins to their permissions. */
export const adminPermissionGuard = (req: Request, _res: Response, next: NextFunction) => {
  const needed = permissionForPath(apiPath(req));
  if (needed === 'any') {return next();}
  loadAdminAccess((req as unknown as { user?: { id?: string; email?: string } }).user ?? {})
    .then(({ permissions }) => {
      if (permissions === null) {return next();}
      if (needed !== 'full' && permissions.includes(needed)) {return next();}
      next(
        new AppError(
          needed === 'full'
            ? 'Only admins with full access can do this.'
            : `Your admin account does not have access to ${ADMIN_PERMISSIONS[needed].toLowerCase()}.`,
          403
        )
      );
    })
    .catch(next);
};
