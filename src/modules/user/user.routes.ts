import { ReviewSpecialtySchema } from '../creator/creator.logic.js';
import { creatorService } from '../creator/creator.service.js';
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import express from 'express';
import { requireAdmin, requireInstructor, requireStudent } from '../../middleware/auth.js';
import { generalLimiter } from '../../middleware/security.js';
import { validate } from '../../middleware/validation.js';
import { userController } from './user.controller.js';
import {
  adminCreateUserSchema,
  changePasswordSchema,
  toggleWishlistSchema,
  updateStudentSettingsSchema,
  wishlistItemIdSchema,
  adminInstructorActionSchema,
  adminInstructorIdSchema,
  adminUserActionSchema,
  adminUserIdSchema,
  getSingleInstructorSchema,
  getSingleUserSchema,
  updateInstructorSettingsSchema,
} from './user.validation.js';

const router = express.Router({ caseSensitive: true });

router.use(generalLimiter);

router.get('/student/me/dashboard', requireStudent, userController.getStudentDashboard);
router.get(
  '/student/me/instructors',
  requireStudent,
  userController.getStudentPurchasedCourseInstructors
);

router.get('/student/me/wishlist', requireStudent, userController.getMyWishlist);
router.post(
  '/student/me/wishlist',
  requireStudent,
  validate(toggleWishlistSchema),
  userController.toggleWishlist
);
router.delete(
  '/student/me/wishlist/:id',
  requireStudent,
  validate(wishlistItemIdSchema),
  userController.removeWishlistItem
);
router.get('/student/me/settings', requireStudent, userController.getStudentSettings);
router.patch(
  '/student/me/settings',
  requireStudent,
  validate(updateStudentSettingsSchema),
  userController.updateStudentSettings
);
router.patch(
  '/student/me/password',
  requireStudent,
  validate(changePasswordSchema),
  userController.changePassword
);

router.get('/:email', validate(getSingleUserSchema), userController.getUserByEmail);
router.get(
  '/instructor/:id',
  validate(getSingleInstructorSchema),
  userController.getSingleInstructor
);
router.get('/instructors/all', userController.getAllInstructors);

// Admin Routes
router.get('/admin/users', requireAdmin, userController.getAdminUsers);
router.post(
  '/admin/users',
  requireAdmin,
  validate(adminCreateUserSchema),
  userController.createAdminUser
);
router.get(
  '/admin/users/:id',
  requireAdmin,
  validate(adminUserIdSchema),
  userController.getAdminUserDetails
);
router.patch(
  '/admin/users/:id/action',
  requireAdmin,
  validate(adminUserActionSchema),
  userController.updateAdminUser
);
router.get('/admin/students', requireAdmin, userController.getAllStudentsForAdmin);
router.get('/admin/instructors', requireAdmin, userController.getAdminInstructors);
router.get(
  '/admin/instructors/:id',
  requireAdmin,
  validate(adminInstructorIdSchema),
  userController.getAdminInstructorDetails
);
router.patch(
  '/admin/instructors/:id/action',
  requireAdmin,
  validate(adminInstructorActionSchema),
  userController.updateAdminInstructor
);

router.patch(
  '/admin/instructors/:profileId/specialties/:specialty',
  requireAdmin,
  validate(ReviewSpecialtySchema),
  catchAsync(async (req, res) => {
    ResponseHandler.ok(res, 'Specialty reviewed.', await creatorService.reviewSpecialty(req));
  })
);

router.get('/instructor/me/settings', requireInstructor, userController.getInstructorSettings);
router.patch(
  '/instructor/me/settings',
  requireInstructor,
  validate(updateInstructorSettingsSchema),
  userController.updateInstructorSettings
);

export const UserRoutes = router;
