import { registrationGuard } from '../settings/siteGuards.js';
import express from 'express';
import { optionalAuth } from '../../middleware/auth.js';
import { CreatorApplicationSchema } from '../creator/creator.logic.js';
import { SellerSignupSchema } from '../seller/seller.logic.js';
import { verifyGoogleIdentity } from '../../middleware/googleIdentity.js';
import { adminLoginLimiter, authLimiter } from '../../middleware/security.js';
import { validate } from '../../middleware/validation.js';
import {
  forgotSchema,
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
// One application for instructors, authors and makers. Signed-in users apply for their own
// account; the old path stays for clients that have not updated yet.
for (const path of ['/register-creator', '/register-instructor']) {
  router.post(
    path,
    registrationGuard,
    optionalAuth,
    validate(CreatorApplicationSchema),
    authController.registerInstructor
  );
}
router.post(
  '/register-seller',
  registrationGuard,
  optionalAuth,
  validate(SellerSignupSchema),
  authController.registerSeller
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
