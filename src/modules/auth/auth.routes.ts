import { registrationGuard } from '../settings/siteGuards.js';
import express from 'express';
import { verifyGoogleIdentity } from '../../middleware/googleIdentity.js';
import { adminLoginLimiter, authLimiter } from '../../middleware/security.js';
import { validate } from '../../middleware/validation.js';
import {
  forgotSchema,
  InstructorProfileSchema,
  loginAdminSchema,
  loginSchema,
  registerSchema,
  resendVerificationEmailSchema,
  resetSchema,
  verifyUserSchema,
} from './auth.validation.js';
import { authController } from './auth.controller.js';

const router = express.Router({ caseSensitive: true });

//middleware
router.use(authLimiter);

//routes
router.post('/login', validate(loginSchema), verifyGoogleIdentity, authController.loginUser);
router.post(
  '/admin-login',
  validate(loginAdminSchema),
  adminLoginLimiter,
  authController.loginAdmin
);
router.post(
  '/register',
  registrationGuard,
  validate(registerSchema),
  verifyGoogleIdentity,
  authController.registerStudent
);
router.post(
  '/register-instructor',
  registrationGuard,
  validate(InstructorProfileSchema),
  authController.registerInstructor
);
router.post('/verify-user', validate(verifyUserSchema), authController.verifyUser);
router.post(
  '/resend-verification',
  validate(resendVerificationEmailSchema),
  authController.resendVerificationEmail
);
router.post('/forgot-password', validate(forgotSchema), authController.forgotPassword);
router.post('/reset-password', validate(resetSchema), authController.resetPassword);
router.post('/logout', authController.logoutCurrentDevice);
router.post('/logout-all', authController.logoutAllDevices);
router.post('/refresh', authController.refreshAccessToken);

//named export
export const AuthRoutes = router;
