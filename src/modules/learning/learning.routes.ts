/* eslint-disable @typescript-eslint/explicit-function-return-type */
import express, { type Request } from 'express';
import { requireAdmin, requireAuth, requireInstructor } from '../../middleware/auth.js';
import { generalLimiter } from '../../middleware/security.js';
import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { learningService as s } from './learning.service.js';

const ok = (message: string, run: (req: Request) => Promise<unknown>, created = false) =>
  catchAsync(async (req, res): Promise<void> => {
    res.set('Cache-Control', 'no-store');
    const data = await run(req);
    if (created) {ResponseHandler.created(res, message, data);}
    else {ResponseHandler.ok(res, message, data);}
  });

const router = express.Router({ caseSensitive: true });
router.use(generalLimiter);

// Private lesson notes.
router.get('/lessons/:lessonId/notes', requireAuth, ok('Notes retrieved', s.listNotes));
router.post('/lessons/:lessonId/notes', requireAuth, ok('Note saved', s.createNote, true));
router.patch('/notes/:noteId', requireAuth, ok('Note updated', s.updateNote));
router.delete('/notes/:noteId', requireAuth, ok('Note deleted', s.deleteNote));

// Lesson Q&A.
router.get('/lessons/:lessonId/questions', requireAuth, ok('Questions retrieved', s.listQuestions));
router.post('/lessons/:lessonId/questions', requireAuth, ok('Question posted', s.askQuestion, true));
router.get('/questions/:questionId', requireAuth, ok('Question retrieved', s.getQuestion));
router.post('/questions/:questionId/replies', requireAuth, ok('Reply posted', s.reply, true));
router.patch('/comments/:commentId', requireAuth, ok('Reply updated', s.editComment));
router.delete('/comments/:commentId', requireAuth, ok('Reply deleted', s.deleteComment));
router.get('/instructor/questions', requireInstructor, ok('Questions retrieved', s.instructorQuestions));

// Progress and certificates.
router.get('/courses/:courseId/progress', requireAuth, ok('Progress retrieved', s.courseProgress));
router.post('/courses/:courseId/certificate', requireAuth, ok('Certificate ready', s.claimCertificate));
router.get('/certificates', requireAuth, ok('Certificates retrieved', s.myCertificates));
router.get('/certificates/verify/:code', ok('Certificate found', s.verifyCertificate));
router.get('/admin/certificates', requireAdmin, ok('Certificates retrieved', s.adminCertificates));
router.patch('/admin/certificates/:certificateId', requireAdmin, ok('Certificate updated', s.adminSetCertificate));

export const LearningRoutes = router;
