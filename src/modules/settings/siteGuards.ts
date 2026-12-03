import type { NextFunction, Request, Response } from 'express';
import JwtService from '../../utils/jwt.js';
import ResponseHandler from '../../utils/response.js';
import { settingsService } from './settings.service.js';

const ADMIN_ROLES = ['ADMIN', 'SUPERADMIN'];

/**
 * Paths (relative to /api/v1) that keep working during maintenance so the
 * site can show its maintenance page, admins can sign in, and payment and
 * OAuth callbacks are not lost.
 */
const MAINTENANCE_ALLOW = [
  /^\/settings\/public$/,
  /^\/appearance$/,
  /^\/auth\/(admin-login|refresh|logout|logout-all)$/,
  /^\/order\/(validate-ipn|uddoktapay-webhook|verify-payment|eps\/verify)$/,
  /^\/course\/video\/oauth\/callback$/,
];

const isAdminRequest = (req: Request): boolean => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return false;
  }
  try {
    const decoded = JwtService.verifyToken(header.slice(7), 'ACCESS') as { role?: string[] | string };
    const roles = Array.isArray(decoded.role) ? decoded.role : [decoded.role ?? ''];
    return roles.some(role => ADMIN_ROLES.includes(String(role)));
  } catch {
    return false;
  }
};

/** Returns 503 to everyone except admins while maintenance mode is on. */
export const maintenanceGuard = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<Response | void> => {
  if (req.method === 'OPTIONS' || MAINTENANCE_ALLOW.some(pattern => pattern.test(req.path))) {
    return next();
  }
  const settings = await settingsService.getSiteSettingsSafe();
  if (!settings.maintenanceMode || isAdminRequest(req)) {
    return next();
  }
  res.set('Retry-After', '600');
  return ResponseHandler.serviceUnavailable(
    res,
    settings.maintenanceMessage ?? `${settings.platformName} is under maintenance. Please try again soon.`
  );
};

/** Blocks new accounts when an admin has closed registration. */
export const registrationGuard = async (
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<Response | void> => {
  const settings = await settingsService.getSiteSettingsSafe();
  if (settings.registrationOpen) {
    return next();
  }
  return ResponseHandler.forbidden(res, 'New registrations are closed right now. Please try again later.');
};
