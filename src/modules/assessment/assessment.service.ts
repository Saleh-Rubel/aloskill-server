import { queueLearnerSync } from '../gamification/gamification.service.js';
import type { Request } from 'express';
import { getDatabaseClient as db } from '../../config/database.js';
import type { Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import { assertCourseEditor, identity } from '../course/video.service.js';
import { SUBMIT_GRACE_MS, deadline, expired as pastDeadline, grade, publicQuestions, summarizeQuizResults, validateAnswers, type Answers, type AttemptData, type QuizStudentSummary } from './assessment.logic.js';

/** Deadline check used for every server decision: includes the submit grace window. */
const expired = (data: AttemptData): boolean => pastDeadline(data, new Date(), SUBMIT_GRACE_MS);
import { syncEnrollmentProgress } from '../learning/learning.progress.js';

type Tx = Prisma.TransactionClient;
const lessonInclude = { module: { include: { course: true } }, quiz: { include: { questions: { orderBy: { position: 'asc' as const }, include: { options: { orderBy: { position: 'asc' as const } } } } } } };

export async function studentLesson(req: Request, lessonId: string) {
  const userId = await identity(req);
  const lesson = await db().lesson.findFirst({ where: { id: lessonId, deletedAt: null, module: { deletedAt: null, course: { deletedAt: null } } }, include: lessonInclude });
  if (!lesson) throw new AppError('Lesson not found.', 404);
  const enrollment = await db().enrollment.findFirst({ where: { userId, courseId: lesson.module.courseId, deletedAt: null, status: { in: ['ACTIVE', 'COMPLETED'] } }, select: { id: true } });
  if (!enrollment) throw new AppError('Enroll in this course to access its assessments.', 403);
  return { userId, lesson };
}

// Serialize all starts and writes for this student/quiz across every API server.
async function lock(tx: Tx, key: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`;
}

function dataOf(attempt: { submissionData: unknown }): AttemptData {
  const data = attempt.submissionData as AttemptData | null;
  if (!data?.snapshot || data.version !== 1) throw new AppError('This legacy attempt cannot be resumed.', 409);
  return data;
}

function publicAttempt(attempt: { id: string; startedAt: Date; submittedAt: Date | null; scoreAchieved: unknown; isPassed: boolean; submissionData: unknown }) {
  const data = attempt.submissionData as AttemptData | null;
  return { id: attempt.id, startedAt: attempt.startedAt, submittedAt: attempt.submittedAt, deadlineAt: data?.deadlineAt ?? null,
    scoreAchieved: attempt.submittedAt ? Number(attempt.scoreAchieved) : null, isPassed: attempt.submittedAt ? attempt.isPassed : null,
    answers: data?.answers ?? {}, questions: data?.snapshot ? publicQuestions(data.snapshot) : [],
    ...(attempt.submittedAt && data?.snapshot ? { earnedPoints: grade(data.snapshot, data.answers).earnedPoints, totalPoints: grade(data.snapshot, data.answers).totalPoints } : {}) };
}

async function finalize(tx: Tx, attempt: Awaited<ReturnType<Tx['quizResult']['findFirstOrThrow']>>, data: AttemptData) {
  const result = grade(data.snapshot, data.answers);
  const row = await tx.quizResult.update({ where: { id: attempt.id }, data: { scoreAchieved: result.scoreAchieved, isPassed: result.isPassed, submittedAt: new Date(), submissionData: data as unknown as Prisma.InputJsonValue } });
  if (result.isPassed) {
    const quiz = await tx.quiz.findUniqueOrThrow({ where: { id: attempt.quizId }, include: { lesson: { include: { module: true } } } });
    if (quiz.lesson?.type === 'QUIZ') await completeStandalone(tx, attempt.userId, quiz.lesson.id, quiz.lesson.module.courseId);
  }
  return row;
}

async function completeStandalone(tx: Tx, userId: string, lessonId: string, courseId: string) {
  await tx.lessonProgress.upsert({ where: { userId_lessonId: { userId, lessonId } },
    create: { userId, lessonId, courseId, completed: true, progressValue: 100, lastPosition: 0, completedAt: new Date() },
    update: { completed: true, progressValue: 100, completedAt: new Date() } });
  await syncEnrollmentProgress(tx, userId, courseId);
}

export async function overview(req: Request) {
  const { userId, lesson } = await studentLesson(req, String(req.params.lessonId));
  const quiz = lesson.quiz?.isActive ? lesson.quiz : null;
  const attempts = quiz ? await db().$transaction(async tx => {
    await lock(tx, `${userId}:${quiz.id}`);
    const rows = await tx.quizResult.findMany({ where: { userId, quizId: quiz.id }, orderBy: { startedAt: 'desc' } });
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (!row.submittedAt && expired(dataOf(row))) rows[i] = await finalize(tx, row, dataOf(row));
    }
    return rows;
  }) : [];
  const submissions = await db().assignmentSubmission.findMany({ where: { userId, lessonId: lesson.id }, orderBy: { createdAt: 'desc' } });
  return { quiz: quiz ? { id: quiz.id, title: quiz.title, description: quiz.description, duration: quiz.duration, passingScore: quiz.passingScore,
    attemptsAllowed: quiz.attemptsAllowed, questionCount: quiz.questions.length, totalPoints: quiz.questions.reduce((sum, q) => sum + q.points, 0) } : null,
    attempts: attempts.map(publicAttempt), activeAttempt: attempts.find(a => !a.submittedAt) ? publicAttempt(attempts.find(a => !a.submittedAt)!) : null,
    attemptsRemaining: quiz ? Math.max(0, quiz.attemptsAllowed - attempts.length) : 0, assignment: lesson.assignment, submissions: await attachFiles(submissions), serverTime: new Date().toISOString() };
}

export async function start(req: Request) {
  const { userId, lesson } = await studentLesson(req, String(req.params.lessonId));
  const quiz = lesson.quiz?.isActive ? lesson.quiz : null;
  if (!quiz || !quiz.questions.length) throw new AppError('No published quiz is available for this lesson.', 404);
  const attempt = await db().$transaction(async tx => {
    await lock(tx, `${userId}:${quiz.id}`);
    const rows = await tx.quizResult.findMany({ where: { quizId: quiz.id, userId }, orderBy: { startedAt: 'desc' } });
    const active = rows.find(row => !row.submittedAt);
    if (active) {
      const data = dataOf(active);
      if (!expired(data)) return active;
      await finalize(tx, active, data);
    }
    if (rows.length >= quiz.attemptsAllowed) throw new AppError('You have used all quiz attempts.', 409);
    const startedAt = new Date();
    const data: AttemptData = { version: 1, answers: {}, deadlineAt: deadline(startedAt, quiz.duration), snapshot: { title: quiz.title, passingScore: quiz.passingScore,
      questions: quiz.questions.map(q => ({ id: q.id, text: q.text, type: q.type, points: q.points, options: q.options.map(o => ({ id: o.id, text: o.text, isCorrect: o.isCorrect })) })) } };
    return tx.quizResult.create({ data: { quizId: quiz.id, userId, startedAt, submissionData: data as unknown as Prisma.InputJsonValue } });
  });
  return { ...publicAttempt(attempt), serverTime: new Date().toISOString() };
}

export async function writeAttempt(req: Request, submit: boolean, answers: Answers) {
  const userId = await identity(req);
  const initial = await db().quizResult.findFirst({ where: { id: String(req.params.attemptId), userId }, include: { quiz: { select: { lessonId: true } } } });
  if (!initial) throw new AppError('Attempt not found.', 404);
  await studentLesson(req, initial.quiz.lessonId);
  const row = await db().$transaction(async tx => {
    await lock(tx, `${userId}:${initial.quizId}`);
    const attempt = await tx.quizResult.findFirstOrThrow({ where: { id: initial.id, userId } });
    if (attempt.submittedAt) return attempt; // Submission retries are idempotent.
    const data = dataOf(attempt);
    if (expired(data)) return finalize(tx, attempt, data); // Payloads after the grace window never overwrite saved answers.
    try { validateAnswers(data.snapshot, answers); } catch (error) { throw new AppError((error as Error).message, 400); }
    data.answers = answers;
    if (submit) return finalize(tx, attempt, data);
    return tx.quizResult.update({ where: { id: attempt.id }, data: { submissionData: data as unknown as Prisma.InputJsonValue } });
  });
  if (row.submittedAt && row.isPassed) queueLearnerSync(userId);
  return { ...publicAttempt(row), serverTime: new Date().toISOString() };
}

export async function quizResults(req: Request): Promise<{
  quizzes: { id: string; title: string; isActive: boolean; passingScore: number; attemptsAllowed: number; lessonId: string | null; lessonTitle: string }[];
  students: (QuizStudentSummary & { student: { id: string; email: string; displayName: string | null } })[];
  truncated: boolean;
}> {
  const courseId = String(req.params.courseId);
  await assertCourseEditor(req, courseId);
  const quizzes = await db().quiz.findMany({ where: { lesson: { deletedAt: null, module: { courseId, deletedAt: null } } },
    select: { id: true, title: true, isActive: true, passingScore: true, attemptsAllowed: true,
      lesson: { select: { id: true, title: true, position: true, module: { select: { position: true } } } } } });
  const rows = await db().quizResult.findMany({ where: { quizId: { in: quizzes.map(q => q.id) } }, orderBy: { startedAt: 'desc' }, take: 5000,
    select: { id: true, quizId: true, userId: true, scoreAchieved: true, isPassed: true, startedAt: true, submittedAt: true } });
  const users = await db().user.findMany({ where: { id: { in: [...new Set(rows.map(r => r.userId))] } },
    select: { id: true, email: true, studentProfile: { select: { displayName: true } } } });
  const students = summarizeQuizResults(rows).map(row => {
    const user = users.find(u => u.id === row.userId);
    return { ...row, student: { id: row.userId, email: user?.email ?? '', displayName: user?.studentProfile?.displayName ?? null } };
  });
  return {
    quizzes: quizzes
      .sort((a, b) => (a.lesson?.module.position ?? 0) - (b.lesson?.module.position ?? 0) || (a.lesson?.position ?? 0) - (b.lesson?.position ?? 0))
      .map(q => ({ id: q.id, title: q.title, isActive: q.isActive, passingScore: q.passingScore, attemptsAllowed: q.attemptsAllowed,
        lessonId: q.lesson?.id ?? null, lessonTitle: q.lesson?.title ?? '' })),
    students,
    truncated: rows.length === 5000,
  };
}

export interface AssignmentConfig { title?: string; instructions?: string; submissionTypes?: string[]; dueAt?: string | null; allowLate?: boolean; maxAttempts?: number; passingScore?: number }

async function attachFiles<T extends { fileIds: string[] }>(rows: T[]) {
  const files = await db().assignmentFile.findMany({ where: { id: { in: rows.flatMap(row => row.fileIds) } }, select: { id: true, name: true, mimeType: true, size: true } });
  return rows.map(row => ({ ...row, files: row.fileIds.map(id => files.find(file => file.id === id)).filter(Boolean) }));
}

export async function submitAssignment(req: Request, input: { text?: string; link?: string; fileIds: string[] }) {
  const { userId, lesson } = await studentLesson(req, String(req.params.lessonId));
  const config = lesson.assignment as AssignmentConfig | null;
  if (!config) throw new AppError('This lesson has no assignment.', 404);
  const allowed = config.submissionTypes ?? ['TEXT', 'LINK', 'FILE'];
  if (input.text && !allowed.includes('TEXT') || input.link && !allowed.includes('LINK') || input.fileIds.length && !allowed.includes('FILE')) throw new AppError('This submission format is not enabled by your instructor.', 400);
  if (!input.text?.trim() && !input.link && !input.fileIds.length) throw new AppError('Add a response, project link, or file.', 400);
  if (config.dueAt && new Date() > new Date(config.dueAt) && !config.allowLate) throw new AppError('The assignment deadline has passed.', 409);
  const row = await db().$transaction(async tx => {
    await lock(tx, `assignment:${userId}:${lesson.id}`);
    const existing = await tx.assignmentSubmission.findMany({ where: { userId, lessonId: lesson.id }, orderBy: { createdAt: 'desc' } });
    const latest = existing[0];
    if (latest && latest.status !== 'RESUBMISSION_REQUESTED') throw new AppError('Your assignment is already submitted. Your instructor can request a revision.', 409);
    if (config.maxAttempts && existing.length >= config.maxAttempts) throw new AppError('The assignment submission limit has been reached.', 409);
    const files = await tx.assignmentFile.findMany({ where: { id: { in: input.fileIds }, userId, lessonId: lesson.id } });
    if (files.length !== input.fileIds.length) throw new AppError('A file does not belong to this lesson and student.', 400);
    return tx.assignmentSubmission.create({ data: { lessonId: lesson.id, userId, text: input.text?.trim() || null, link: input.link || null, fileIds: input.fileIds, status: 'SUBMITTED' } });
  });
  return (await attachFiles([row]))[0];
}

export async function reviewSubmissions(req: Request) {
  const courseId = String(req.params.courseId);
  await assertCourseEditor(req, courseId);
  const rows = await db().assignmentSubmission.findMany({ where: { lesson: { module: { courseId } } }, orderBy: { createdAt: 'desc' }, take: 500,
    include: { lesson: { select: { id: true, title: true, assignment: true } }, user: { select: { id: true, email: true, studentProfile: { select: { displayName: true } } } } } });
  return attachFiles(rows);
}

export async function gradeAssignment(req: Request, input: { score?: number; feedback: string; status: 'GRADED' | 'RESUBMISSION_REQUESTED' }) {
  const userId = await identity(req);
  const row = await db().assignmentSubmission.findUnique({ where: { id: String(req.params.submissionId) }, include: { lesson: { include: { module: true } } } });
  if (!row) throw new AppError('Submission not found.', 404);
  await assertCourseEditor(req, row.lesson.module.courseId);
  return db().$transaction(async tx => {
    await lock(tx, `assignment:${row.userId}:${row.lessonId}`);
    const latest = await tx.assignmentSubmission.findFirst({ where: { userId: row.userId, lessonId: row.lessonId }, orderBy: { createdAt: 'desc' } });
    if (latest?.id !== row.id) throw new AppError('Grade the latest revision of this assignment.', 409);
    const result = await tx.assignmentSubmission.update({ where: { id: row.id }, data: { status: input.status, score: input.status === 'GRADED' ? input.score! : null,
      feedback: input.feedback, gradedById: userId, gradedAt: new Date() } });
    const config = row.lesson.assignment as AssignmentConfig | null;
    if (row.lesson.type === 'ASSIGNMENT' && input.status === 'GRADED' && input.score! >= (config?.passingScore ?? 0)) await completeStandalone(tx, row.userId, row.lessonId, row.lesson.module.courseId);
    return (await attachFiles([result]))[0];
  });
}
