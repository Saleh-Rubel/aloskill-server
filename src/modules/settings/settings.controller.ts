import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { settingsService } from './settings.service.js';

const getPublicSettings = catchAsync(async (_req, res): Promise<void> => {
  res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=300');
  ResponseHandler.ok(res, 'Site settings retrieved', await settingsService.getSiteSettingsSafe());
});

const getAdminSettings = catchAsync(async (_req, res): Promise<void> => {
  res.set('Cache-Control', 'no-store');
  ResponseHandler.ok(res, 'Site settings retrieved', await settingsService.getSiteSettings());
});

const updateSettings = catchAsync(async (req, res): Promise<void> => {
  res.set('Cache-Control', 'no-store');
  ResponseHandler.ok(res, 'Site settings updated', await settingsService.updateSiteSettings(req));
});

export const settingsController = { getPublicSettings, getAdminSettings, updateSettings };
