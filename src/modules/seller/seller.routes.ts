/* eslint-disable @typescript-eslint/explicit-function-return-type */
import express, { type Request } from 'express';
import { requireAdmin, requireAuth } from '../../middleware/auth.js';
import { generalLimiter } from '../../middleware/security.js';
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import rateLimit from 'express-rate-limit';
import { AppError } from '../../middleware/errorHandler.js';
import { detectImageKind } from '../../utils/imageOptimizer.js';
import { courseService } from '../course/course.service.js';
import { signupImageUpload } from '../course/course.signupUpload.js';
import { currentSeller, sellerService } from './seller.service.js';

const router = express.Router({ caseSensitive: true });
router.use(generalLimiter);

const handle = (message: string, work: (req: Request) => Promise<unknown>) =>
  catchAsync(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    ResponseHandler.ok(res, message, await work(req));
  });

// The signed-in seller. Roles are re-checked in the database on every call
// (a user who just joined has the SELLER role before their token is refreshed).
router.get('/me', requireAuth, handle('Shop loaded.', sellerService.getMe));
router.patch('/me', requireAuth, handle('Shop saved.', sellerService.updateMe));
router.get('/me/overview', requireAuth, handle('Overview loaded.', sellerService.overview));
router.get('/me/products', requireAuth, handle('Products loaded.', sellerService.listMyProducts));
router.post('/me/products', requireAuth, handle('Product saved.', req => sellerService.saveMyProduct(req, false)));
router.patch('/me/products/:id', requireAuth, handle('Product saved.', req => sellerService.saveMyProduct(req, true)));
router.delete('/me/products/:id', requireAuth, handle('Product deleted.', sellerService.deleteMyProduct));
router.delete('/me/products/:id/changes', requireAuth, handle('Change withdrawn.', sellerService.withdrawChanges));
router.get('/me/sales', requireAuth, handle('Sales loaded.', sellerService.mySales));

/**
 * Product photos and shop logo. Images only (JPEG, PNG, WebP, 5 MB, checked by
 * type and file signature, re-compressed by the server); the storage folder
 * is the seller's own, chosen here, never by the client.
 */
const sellerUploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, message: 'Too many uploads. Please try again later.' },
});
router.post(
  '/me/upload-image',
  requireAuth,
  sellerUploadLimiter,
  signupImageUpload,
  handle('Image uploaded.', async req => {
    const { profile } = await currentSeller(req);
    if (!req.file?.buffer || !detectImageKind(req.file.buffer)) {
      throw new AppError('Please upload a valid JPEG, PNG or WebP image.', 400);
    }
    return courseService.createFileToBunny(req, `sellers/${profile.id}`);
  })
);

// Admin
router.get('/admin', requireAdmin, handle('Sellers loaded.', sellerService.adminList));
router.get('/admin/:id', requireAdmin, handle('Seller loaded.', sellerService.adminDetail));
router.patch('/admin/:id', requireAdmin, handle('Seller updated.', sellerService.adminDecide));
router.patch('/admin/:id/commission', requireAdmin, handle('Commission saved.', sellerService.adminSetCommission));

export const SellerRoutes = router;
