import express from 'express';
import { requireAdmin } from '../../middleware/auth.js';
import { generalLimiter } from '../../middleware/security.js';
import { validate } from '../../middleware/validation.js';
import { userController } from '../user/user.controller.js';
import { changePasswordSchema } from '../user/user.validation.js';
import { adminCategoriesController } from './admin.categories.js';
import { adminController } from './admin.controller.js';
import { adminReviewsController } from './admin.reviews.js';
import { adminSecurityController } from './admin.security.js';
import { adminTeamController } from './admin.team.js';

const router = express.Router({ caseSensitive: true });
router.use(generalLimiter, requireAdmin);
router.get('/nav-counts', adminController.navCounts);
router.get('/dashboard', adminController.adminDashboard);
router.get('/me/access', adminTeamController.myAccess);
// The signed-in admin changes their own password (same rules as students).
router.patch('/me/password', validate(changePasswordSchema), userController.changePassword);
router.get('/team', adminTeamController.list);
router.post('/team', adminTeamController.add);
router.patch('/team/:userId', adminTeamController.update);
router.delete('/team/:userId', adminTeamController.remove);
router.post('/team/:userId/reset-password', adminTeamController.sendPasswordReset);
// Course categories (also the Become an Instructor "Proposed Course Category" list)
router.get('/course-categories', adminCategoriesController.list);
router.post('/course-categories', adminCategoriesController.create);
router.patch('/course-categories/:categoryId', adminCategoriesController.update);
router.delete('/course-categories/:categoryId', adminCategoriesController.remove);
router.get('/courses', adminController.adminCourses);
router.patch('/courses/:courseId/action', adminController.adminCourseAction);
router.get('/all-approvals', adminController.allApprovals);
router.get('/approvals/:type/:id', adminController.approvalDetail);
router.patch('/approvals/:type/:id', adminController.decideApproval);
// Security
router.get('/security/summary', adminSecurityController.summary);
router.get('/audit-logs', adminSecurityController.listAuditLogs);
router.get('/sessions', adminSecurityController.listSessions);
router.post('/sessions/:sessionId/revoke', adminSecurityController.revokeSession);
router.post('/users/:userId/revoke-sessions', adminSecurityController.revokeUserSessions);
// Reviews moderation
router.get('/reviews', adminReviewsController.list);
router.patch('/reviews/:reviewId', adminReviewsController.moderate);
export const AdminRoutes = router;
