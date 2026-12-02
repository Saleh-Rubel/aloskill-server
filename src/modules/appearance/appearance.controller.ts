import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { appearanceService } from './appearance.service.js';

const getAppearance = catchAsync(async (_req, res): Promise<void> => {
  // Short shared cache: the frontend also caches and revalidates on save.
  res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=300');
  ResponseHandler.ok(res, 'Site appearance retrieved', await appearanceService.getAppearance());
});

const getOptions = catchAsync((_req, res): Promise<void> => {
  ResponseHandler.ok(res, 'Appearance options retrieved', appearanceService.getOptions());
  return Promise.resolve();
});

const updateAppearance = catchAsync(async (req, res): Promise<void> => {
  res.set('Cache-Control', 'no-store');
  ResponseHandler.ok(res, 'Site appearance updated', await appearanceService.updateAppearance(req));
});

export const appearanceController = { getAppearance, getOptions, updateAppearance };
