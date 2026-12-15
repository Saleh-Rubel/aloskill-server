/* eslint-disable @typescript-eslint/explicit-function-return-type */
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { bundleService } from './bundle.service.js';

const ok = (message: string, run: (req: Parameters<Parameters<typeof catchAsync>[0]>[0]) => Promise<unknown>, noStore = true) =>
  catchAsync(async (req, res): Promise<void> => {
    if (noStore) {res.set('Cache-Control', 'no-store');}
    ResponseHandler.ok(res, message, await run(req));
  });

export const bundleController = {
  listPublic: ok('Bundles retrieved', bundleService.listPublic, false),
  getPublic: ok('Bundle retrieved', bundleService.getPublic, false),
  getForCheckout: ok('Bundle retrieved', bundleService.getForCheckout),
  eligibleItems: ok('Items retrieved', bundleService.eligibleItems),
  listOwn: ok('Bundles retrieved', bundleService.listOwn),
  createOwn: catchAsync(async (req, res): Promise<void> => {
    ResponseHandler.created(res, 'Bundle created', await bundleService.createOwn(req));
  }),
  updateOwn: ok('Bundle updated', bundleService.updateOwn),
  deleteOwn: ok('Bundle deleted', bundleService.deleteOwn),
  listAdmin: ok('Bundles retrieved', bundleService.listAdmin),
  setAdminStatus: ok('Bundle updated', bundleService.setAdminStatus),
  sellerEligibleItems: ok('Items retrieved', bundleService.sellerEligibleItems),
  sellerListOwn: ok('Combos retrieved', bundleService.sellerListOwn),
  sellerCreate: catchAsync(async (req, res): Promise<void> => {
    ResponseHandler.created(res, 'Combo created', await bundleService.sellerCreate(req));
  }),
  sellerUpdate: ok('Combo updated', bundleService.sellerUpdate),
  sellerDelete: ok('Combo deleted', bundleService.sellerDelete),
};
