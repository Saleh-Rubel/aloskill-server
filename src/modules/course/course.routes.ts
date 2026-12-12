import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import multer from 'multer';
import {
  optionalAuth,
  requireAdmin,
  requireAuth,
  requireInstructor,
  requireStudent,
} from '../../middleware/auth.js';
import {
  FILE_UPLOAD_MAX_BYTES,
  generalLimiter,
  instructorQueryLimiter,
} from '../../middleware/security.js';
import { validate } from '../../middleware/validation.js';
import { courseController } from './course.controller.js';
import { downloadCourseAttachment } from './course.attachments.js';
import catchAsync from '../../utils/asyncHandler.js';
import {
  signupImageUpload,
  signupUploadLimiter,
  uploadSignupImage,
} from './course.signupUpload.js';
import {
  recordSecurityEvent,
  SecurityEventSchema,
  securityEventLimiter,
} from './course.security.js';
import {
  CreateCourseReviewSchema,
  CreateCourseSchema,
  GetAndDeleteFileSchema,
  GetAndDeleteVideoSchema,
  GetSecureVideoToken,
} from './course.validation.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: FILE_UPLOAD_MAX_BYTES,
    files: 1,
  },
});

// Multer errors are not AppErrors, so without this a too-large file came back
// as a bare "Internal server error".
const singleFileUpload: express.RequestHandler = (req, res, next) => {
  upload.single('file')(req, res, error => {
    if (!error) {
      next();
      return;
    }
    if (error instanceof multer.MulterError) {
      const message =
        error.code === 'LIMIT_FILE_SIZE'
          ? `Files must be at most ${FILE_UPLOAD_MAX_BYTES / 1024 / 1024} MB.`
          : error.code === 'LIMIT_FILE_COUNT' || error.code === 'LIMIT_UNEXPECTED_FILE'
            ? 'Upload one file at a time in the "file" field.'
            : 'The file could not be read. Please try again.';
      res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ success: false, message });
      return;
    }
    next(error);
  });
};

// Caps how many files one account can push into storage. Admins are exempt
// (bulk book import uploads hundreds of covers and PDFs in one go).
const userUploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 200,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: req =>
    ((req.user as { role?: string[] } | undefined)?.role ?? []).some(
      role => role === 'ADMIN' || role === 'SUPERADMIN'
    ),
  keyGenerator: req => {
    const user = req.user as { id?: string } | undefined;
    return user?.id ? `upload:${user.id}` : ipKeyGenerator(req.ip ?? '');
  },
  message: { success: false, message: 'Too many uploads. Please try again in an hour.' },
});

const router = express.Router({ caseSensitive: true });

router.use(generalLimiter);

router.post(
  '/create-course',
  requireInstructor,
  validate(CreateCourseSchema),
  courseController.createCourse
);

router.patch(
  '/editOrUpdate-course',
  requireInstructor,
  validate(CreateCourseSchema),
  courseController.updateCourse
);

router.get(
  '/instructor/allCourses',
  requireInstructor,
  courseController.getAllCoursesForInstructor
);

router.get('/student/allCourses', requireStudent, courseController.getAllCoursesForStudent);

router.get('/public/allCourses', optionalAuth, courseController.getAllCoursesForPublic);

router.get(
  '/admin/student-view',
  requireAdmin,
  courseController.getAllCoursesForAdminDashboardStudentView
);

router.get(
  '/course/:courseId',
  requireInstructor,
  courseController.getSingleCourseForInstructorView
);

router.get('/public/viewCourse/:courseId', courseController.getSingleCourseForPublicView);
router.get('/public/viewCourse/:courseId/reviews', courseController.getCourseReviews);
router.get('/public/testimonials', courseController.getCourseTestimonials);
router.get('/user/:courseId/review-status', requireStudent, courseController.getCourseReviewStatus);
router.post(
  '/user/:courseId/reviews',
  requireStudent,
  validate(CreateCourseReviewSchema),
  courseController.submitCourseReview
);

router.get(
  '/private/viewCourse/:courseId/:userId',
  requireStudent,
  courseController.getSingleCourseForPaidView
);

router.get(
  '/private/attachments/:courseId/:lessonId',
  requireStudent,
  catchAsync(downloadCourseAttachment)
);

router.get(
  '/getAndEditCourse/:courseId',
  requireInstructor,
  courseController.getSingleCourseForInstructorEdit
);

router.get('/category', courseController.getCategories);

router.get('/slug-check/:slug', requireStudent, courseController.checkCourseSlugAvailability);

router.get(
  '/instructors',
  instructorQueryLimiter,
  requireInstructor,
  courseController.getCourseInstructors
);

router.get('/instructor/dashboard', requireInstructor, courseController.getInstructorDashboardData);
// Backward-compatible alias for older frontend builds.
router.get('/instructorDashboard', requireInstructor, courseController.getInstructorDashboardData);

router.get('/instructor/earnings', requireInstructor, courseController.getInstructorEarnings);

router.get('/user/checkout/:courseId', requireAuth, courseController.getSingleCourseForCheckout);

router.get('/tags', instructorQueryLimiter, requireInstructor, courseController.getCourseTags);

router.post('/bunny-signature', requireInstructor, courseController.getBunnySignature);

router.post(
  '/file-upload',
  requireStudent,
  userUploadLimiter,
  singleFileUpload,
  courseController.createFileToBunny
);

// Authenticated uploads for instructors and admins (books, products, settings).
router.post(
  '/instructor-file-upload',
  requireInstructor,
  userUploadLimiter,
  singleFileUpload,
  courseController.createFileToBunny
);

// Public, image-only upload for the instructor sign-up form (no account yet).
router.post(
  '/signup-file-upload',
  signupUploadLimiter,
  signupImageUpload,
  catchAsync(uploadSignupImage)
);

router.get(
  '/get-video',
  requireInstructor,
  validate(GetAndDeleteVideoSchema),
  courseController.getVideo
);

router.post(
  '/get-video-url',
  requireStudent,
  validate(GetSecureVideoToken),
  courseController.getSecureVideoToken
);

router.delete(
  '/delete-video',
  requireInstructor,
  validate(GetAndDeleteVideoSchema),
  courseController.deleteVideo
);

router.delete(
  '/delete-file',
  requireStudent,
  validate(GetAndDeleteFileSchema),
  courseController.deleteFile
);

router.post(
  '/security-event',
  securityEventLimiter,
  requireAuth,
  validate(SecurityEventSchema),
  catchAsync(recordSecurityEvent)
);

router.patch('/update-lesson/:userId', requireStudent, courseController.updateLessonProgress);

export const CourseRoutes = router;
