import type { Request } from 'express';
import { executeDbOperation } from '../../config/database.js';
import { AppError } from '../../middleware/errorHandler.js';
import {
  APPEARANCE_DEFAULTS,
  APPEARANCE_ID,
  BODY_FONTS,
  HEADING_FONTS,
} from './appearance.constants.js';
import { type AppearanceInput, UpdateAppearanceSchema } from './appearance.validation.js';

type AppearanceView = AppearanceInput & { updatedAt: string | null };

const pick = (row: AppearanceInput): AppearanceInput => ({
  bodyFont: row.bodyFont,
  headingFont: row.headingFont,
  baseFontSize: row.baseFontSize,
  primaryColor: row.primaryColor,
  primaryLight: row.primaryLight,
  primaryDark: row.primaryDark,
  navyColor: row.navyColor,
  navyDeep: row.navyDeep,
});

/**
 * Public read. Falls back to defaults when no row exists yet, and drops any
 * stored value that is no longer valid (for example a font removed from the
 * allowlist) so the site always gets a usable theme.
 */
const getAppearance = async (): Promise<AppearanceView> => {
  const row = await executeDbOperation(
    prisma => prisma.siteAppearance.findUnique({ where: { id: APPEARANCE_ID } }),
    'Get site appearance'
  );
  if (!row) {
    return { ...APPEARANCE_DEFAULTS, updatedAt: null };
  }
  const parsed = UpdateAppearanceSchema.safeParse(pick(row as AppearanceInput));
  const safe = parsed.success ? parsed.data : { ...APPEARANCE_DEFAULTS };
  return { ...safe, updatedAt: row.updatedAt.toISOString() };
};

const updateAppearance = (req: Request): Promise<AppearanceView> => {
  const data = UpdateAppearanceSchema.parse(req.body);
  const email: string | undefined = req.user.email;
  if (!email) {
    return Promise.reject(new AppError('Admin access required.', 403));
  }

  return executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        // The route already checks the JWT role; re-check against the database
        // so a stale or revoked token cannot change the site's look.
        const admin = await tx.user.findUnique({
          where: { email, deletedAt: null, status: 'ACTIVE' },
          include: { assignedRole: true },
        });
        if (!admin?.assignedRole.some(r => ['ADMIN', 'SUPERADMIN'].includes(String(r.role)))) {
          throw new AppError('Admin access required.', 403);
        }

        const previous = await tx.siteAppearance.findUnique({ where: { id: APPEARANCE_ID } });
        const saved = await tx.siteAppearance.upsert({
          where: { id: APPEARANCE_ID },
          create: { id: APPEARANCE_ID, ...data, updatedById: admin.id },
          update: { ...data, updatedById: admin.id },
        });
        await tx.auditLog.create({
          data: {
            userId: admin.id,
            action: 'SITE_APPEARANCE_CHANGED',
            entityType: 'SITE_APPEARANCE',
            entityId: APPEARANCE_ID,
            changesBefore: previous ? pick(previous as AppearanceInput) : undefined,
            changesAfter: pick(saved as AppearanceInput),
          },
        });
        return { ...pick(saved as AppearanceInput), updatedAt: saved.updatedAt.toISOString() };
      }),
    'Update site appearance'
  );
};

const getOptions = (): {
  bodyFonts: typeof BODY_FONTS;
  headingFonts: typeof HEADING_FONTS;
  baseFontSize: { min: number; max: number };
  defaults: typeof APPEARANCE_DEFAULTS;
} => ({
  bodyFonts: BODY_FONTS,
  headingFonts: HEADING_FONTS,
  baseFontSize: { min: 14, max: 18 },
  defaults: APPEARANCE_DEFAULTS,
});

export const appearanceService = { getAppearance, updateAppearance, getOptions };
