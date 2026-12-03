import type { Request } from 'express';
import { executeDbOperation } from '../../config/database.js';
import { AppError } from '../../middleware/errorHandler.js';
import { UpdateSiteSettingsSchema } from './settings.validation.js';

/** PlatformSettings is a singleton shared with the finance module. */
export const PLATFORM_SETTINGS_ID = 'aloskill-finance';

export type SiteSettingsView = {
  platformName: string;
  logo: string | null;
  favicon: string | null;
  contactEmail: string | null;
  supportPhone: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  ogImage: string | null;
  whatsappNumber: string | null;
  whatsappMessage: string | null;
  maintenanceMode: boolean;
  maintenanceMessage: string | null;
  registrationOpen: boolean;
  updatedAt: string | null;
};

const DEFAULTS: SiteSettingsView = {
  platformName: 'Aloskill',
  logo: null,
  favicon: null,
  contactEmail: null,
  supportPhone: null,
  seoTitle: null,
  seoDescription: null,
  ogImage: null,
  whatsappNumber: null,
  whatsappMessage: null,
  maintenanceMode: false,
  maintenanceMessage: null,
  registrationOpen: true,
  updatedAt: null,
};

const FIELDS = Object.keys(DEFAULTS).filter(key => key !== 'updatedAt') as Exclude<
  keyof SiteSettingsView,
  'updatedAt'
>[];

const toView = (row: Record<string, unknown> | null): SiteSettingsView => {
  if (!row) {
    return { ...DEFAULTS };
  }
  const view = { ...DEFAULTS } as Record<string, unknown>;
  for (const key of FIELDS) {
    if (row[key] !== undefined) {
      view[key] = row[key];
    }
  }
  view.updatedAt = row.updatedAt instanceof Date ? row.updatedAt.toISOString() : null;
  return view as SiteSettingsView;
};

// Short in-process cache: the maintenance and registration checks run on
// many requests, and settings change rarely. Updates clear it immediately on
// this instance; other instances pick the change up within CACHE_MS.
const CACHE_MS = 10_000;
let cached: { value: SiteSettingsView; at: number } | null = null;

const getSiteSettings = async (): Promise<SiteSettingsView> => {
  if (cached && Date.now() - cached.at < CACHE_MS) {
    return cached.value;
  }
  const row = await executeDbOperation(
    prisma => prisma.platformSettings.findUnique({ where: { id: PLATFORM_SETTINGS_ID } }),
    'Get site settings'
  );
  const value = toView(row as Record<string, unknown> | null);
  cached = { value, at: Date.now() };
  return value;
};

/** Never throws: a settings read failure must not take the whole API down. */
const getSiteSettingsSafe = async (): Promise<SiteSettingsView> => {
  try {
    return await getSiteSettings();
  } catch {
    return cached?.value ?? { ...DEFAULTS };
  }
};

const updateSiteSettings = (req: Request): Promise<SiteSettingsView> => {
  const data = UpdateSiteSettingsSchema.parse(req.body);
  const email: string | undefined = req.user?.email;
  if (!email) {
    return Promise.reject(new AppError('Admin access required.', 403));
  }

  return executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        // Re-check the role in the database so a stale token cannot change settings.
        const admin = await tx.user.findUnique({
          where: { email, deletedAt: null, status: 'ACTIVE' },
          include: { assignedRole: true },
        });
        if (!admin?.assignedRole.some(r => ['ADMIN', 'SUPERADMIN'].includes(String(r.role)))) {
          throw new AppError('Admin access required.', 403);
        }

        const previous = await tx.platformSettings.findUnique({ where: { id: PLATFORM_SETTINGS_ID } });
        const saved = await tx.platformSettings.upsert({
          where: { id: PLATFORM_SETTINGS_ID },
          create: { id: PLATFORM_SETTINGS_ID, financeActivatedAt: new Date(), ...data },
          update: data,
        });
        const before = toView(previous as Record<string, unknown> | null);
        const after = toView(saved as unknown as Record<string, unknown>);
        await tx.auditLog.create({
          data: {
            userId: admin.id,
            action: 'SITE_SETTINGS_CHANGED',
            entityType: 'PLATFORM_SETTINGS',
            entityId: PLATFORM_SETTINGS_ID,
            changesBefore: JSON.parse(JSON.stringify(before)),
            changesAfter: JSON.parse(JSON.stringify(after)),
          },
        });
        cached = { value: after, at: Date.now() };
        return after;
      }),
    'Update site settings'
  );
};

export const settingsService = { getSiteSettings, getSiteSettingsSafe, updateSiteSettings };
