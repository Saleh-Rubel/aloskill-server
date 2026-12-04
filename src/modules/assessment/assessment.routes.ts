import { Router } from 'express';
import multer from 'multer';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth.js';
import { AppError } from '../../middleware/errorHandler.js';
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { identity } from '../course/video.service.js';
import { MAX_ASSIGNMENT_FILE_BYTES, downloadFile, uploadFile } from './assessment.files.js';
import { gradeAssignment, overview, quizResults, reviewSubmissions, start, studentLesson, submitAssignment, writeAttempt } from './assessment.service.js';

export const AssessmentRoutes = Router();
// Keyed per signed-in user, not per IP: many students can share one IP (mobile carrier NAT, campus Wi-Fi).
AssessmentRoutes.use(requireAuth, rateLimit({ windowMs: 15 * 60 * 1000, limit: 600, standardHeaders: true, legacyHeaders: false,
  keyGenerator: req => { const user = req.user as { id?: string; email?: string } | undefined; return user?.id ? `user:${user.id}` : user?.email ? `email:${user.email}` : ipKeyGenerator(req.ip ?? ''); },
  message: { success: false, message: 'Too many assessment requests. Please wait before retrying.' } }));
const answersSchema = z.object({ answers: z.record(z.string().uuid(), z.array(z.string().uuid()).max(20)).refine(a => Object.keys(a).length <= 200, 'Too many answers.') }).strict();
const submissionSchema = z.object({ text: z.string().trim().max(30_000).optional(), link: z.string().url().max(2000).refine(value => ['https:', 'http:'].includes(new URL(value).protocol), 'Use an HTTP or HTTPS project link.').optional(), fileIds: z.array(z.string().uuid()).max(5).default([]) }).strict();
const gradeSchema = z.object({ score: z.number().min(0).max(100).optional(), feedback: z.string().trim().max(10_000).default(''), status: z.enum(['GRADED', 'RESUBMISSION_REQUESTED']) }).strict()
  .refine(value => value.status !== 'GRADED' || value.score !== undefined, 'A grade is required.')
  .refine(value => value.status !== 'RESUBMISSION_REQUESTED' || value.feedback.length > 0, 'Explain the changes the student should make.');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_ASSIGNMENT_FILE_BYTES, files: 1, fields: 0 } });

for (const parameter of ['lessonId', 'attemptId', 'fileId', 'courseId', 'submissionId']) {
  AssessmentRoutes.param(parameter, (_req, _res, next, id: string) => { if (!z.string().uuid().safeParse(id).success) return next(new AppError('Invalid assessment identifier.', 400)); next(); });
}
AssessmentRoutes.get('/lessons/:lessonId', catchAsync(async (req, res) => { ResponseHandler.ok(res, 'Lesson assessments', await overview(req)); }));
AssessmentRoutes.post('/lessons/:lessonId/attempts', catchAsync(async (req, res) => { ResponseHandler.ok(res, 'Quiz attempt ready', await start(req)); }));
AssessmentRoutes.patch('/attempts/:attemptId', catchAsync(async (req, res) => { ResponseHandler.ok(res, 'Answers saved', await writeAttempt(req, false, answersSchema.parse(req.body).answers)); }));
AssessmentRoutes.post('/attempts/:attemptId/submit', catchAsync(async (req, res) => { ResponseHandler.ok(res, 'Quiz result', await writeAttempt(req, true, answersSchema.parse(req.body).answers)); }));
AssessmentRoutes.post('/lessons/:lessonId/submissions', catchAsync(async (req, res) => { ResponseHandler.created(res, 'Assignment submitted', await submitAssignment(req, submissionSchema.parse(req.body))); }));
// Authorize before allocating a multipart upload buffer.
AssessmentRoutes.post('/lessons/:lessonId/files', catchAsync(async (req, _res, next) => { await identity(req); await studentLesson(req, String(req.params.lessonId)); next(); }), upload.single('file'), catchAsync(async (req, res) => { ResponseHandler.created(res, 'Assignment file uploaded', await uploadFile(req)); }));
AssessmentRoutes.get('/files/:fileId', catchAsync(async (req, res) => { await downloadFile(req, res); }));
AssessmentRoutes.get('/courses/:courseId/submissions', catchAsync(async (req, res) => { ResponseHandler.ok(res, 'Assignment submissions', await reviewSubmissions(req)); }));
AssessmentRoutes.get('/courses/:courseId/quiz-results', catchAsync(async (req, res) => { ResponseHandler.ok(res, 'Quiz results', await quizResults(req)); }));
AssessmentRoutes.patch('/submissions/:submissionId/grade', catchAsync(async (req, res) => { ResponseHandler.ok(res, 'Assignment reviewed', await gradeAssignment(req, gradeSchema.parse(req.body))); }));
