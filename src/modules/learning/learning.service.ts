/* eslint-disable require-await */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { randomBytes } from 'node:crypto';
import { type Request } from 'express';
import { executeDbOperation } from '../../config/database.js';
import type { Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import { notificationService } from '../notification/notification.service.js';
import {
  courseRole,
  currentUser,
  displayName,
  lessonAccess,
  personSelect,
  publicPerson,
} from './learning.access.js';
import { syncEnrollmentProgress } from './learning.progress.js';
import {
  NoteSchema,
  NoteUpdateSchema,
  PageQuerySchema,
  QuestionSchema,
  ReplySchema,
  RevokeSchema,
} from './learning.validation.js';

const param = (req: Request, name: string) => {
  const value = String(req.params[name] ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(value)) {throw new AppError('Not found.', 404);}
  return value;
};

const notify = (input: Parameters<typeof notificationService.create>[0]) =>
  notificationService.create(input).catch(error => console.error('Learning notification failed', error));

// ─── Notes ───────────────────────────────────────────────────────────────

const noteView = (n: { id: string; content: string; positionSeconds: number | null; createdAt: Date; updatedAt: Date }) => ({
  id: n.id,
  content: n.content,
  positionSeconds: n.positionSeconds,
  createdAt: n.createdAt,
  updatedAt: n.updatedAt,
});

const listNotes = (req: Request) =>
  executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req);
    const { lesson } = await lessonAccess(prisma, user, param(req, 'lessonId'));
    const notes = await prisma.lessonNote.findMany({
      where: { userId: user.id, lessonId: lesson.id },
      orderBy: [{ positionSeconds: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
      take: 500,
    });
    return notes.map(noteView);
  }, 'List lesson notes');

const createNote = (req: Request) => {
  const input = NoteSchema.parse(req.body ?? {});
  return executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req);
    const { lesson, course } = await lessonAccess(prisma, user, param(req, 'lessonId'));
    const count = await prisma.lessonNote.count({ where: { userId: user.id, lessonId: lesson.id } });
    if (count >= 500) {throw new AppError('You have reached the limit of 500 notes for this lesson.', 409);}
    const note = await prisma.lessonNote.create({
      data: {
        userId: user.id,
        lessonId: lesson.id,
        courseId: course.id,
        content: input.content,
        positionSeconds: input.positionSeconds ?? null,
      },
    });
    return noteView(note);
  }, 'Create lesson note');
};

const ownNote = async (tx: Prisma.TransactionClient, userId: string, id: string) => {
  const note = await tx.lessonNote.findFirst({ where: { id, userId } });
  if (!note) {throw new AppError('Note not found.', 404);}
  return note;
};

const updateNote = (req: Request) => {
  const input = NoteUpdateSchema.parse(req.body ?? {});
  return executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req);
    const note = await ownNote(prisma, user.id, param(req, 'noteId'));
    const saved = await prisma.lessonNote.update({
      where: { id: note.id },
      data: {
        ...(input.content !== undefined ? { content: input.content } : {}),
        ...(input.positionSeconds !== undefined ? { positionSeconds: input.positionSeconds } : {}),
      },
    });
    return noteView(saved);
  }, 'Update lesson note');
};

const deleteNote = (req: Request) =>
  executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req);
    const note = await ownNote(prisma, user.id, param(req, 'noteId'));
    await prisma.lessonNote.delete({ where: { id: note.id } });
    return { id: note.id };
  }, 'Delete lesson note');

// ─── Lesson Q&A ──────────────────────────────────────────────────────────
// A question is a LessonDiscussion; its first comment holds the question
// text and every later comment is a reply.

const commentSelect = {
  id: true,
  content: true,
  createdAt: true,
  isEdited: true,
  isDeleted: true,
  parentCommentId: true,
  authorId: true,
  author: { select: personSelect },
} satisfies Prisma.LessonCommentSelect;

type CommentRow = Prisma.LessonCommentGetPayload<{ select: typeof commentSelect }>;

/** Course staff ids, to mark instructor replies. */
const staffIds = async (tx: Prisma.TransactionClient, course: { createdById: string | null; courseInstructors: { instructorId: string }[] }) => {
  const profileIds = [course.createdById, ...course.courseInstructors.map(i => i.instructorId)].filter(Boolean) as string[];
  const users = await tx.instructorProfile.findMany({ where: { id: { in: profileIds } }, select: { userId: true } });
  return new Set(users.map(u => u.userId));
};

const commentView = (c: CommentRow, staff: Set<string>, viewerId: string) => ({
  id: c.id,
  body: c.isDeleted ? null : c.content,
  deleted: c.isDeleted,
  edited: c.isEdited,
  createdAt: c.createdAt,
  author: publicPerson(c.author),
  isInstructor: staff.has(c.authorId),
  isMine: c.authorId === viewerId,
});

const questionInclude = {
  createdBy: { select: personSelect },
  comments: {
    where: { parentCommentId: null },
    orderBy: { createdAt: 'asc' },
    take: 1,
    select: commentSelect,
  },
  _count: { select: { comments: { where: { isDeleted: false } } } },
} satisfies Prisma.LessonDiscussionInclude;

type QuestionRow = Prisma.LessonDiscussionGetPayload<{ include: typeof questionInclude }>;

const questionSummary = (d: QuestionRow, viewerId: string) => ({
  id: d.id,
  lessonId: d.lessonId,
  title: d.title,
  body: d.comments[0]?.isDeleted ? null : (d.comments[0]?.content ?? null),
  author: publicPerson(d.createdBy),
  isMine: d.createdById === viewerId,
  replies: Math.max(0, d._count.comments - 1),
  answered: Boolean(d.answeredAt),
  createdAt: d.createdAt,
  updatedAt: d.updatedAt,
});

const listQuestions = (req: Request) => {
  const q = PageQuerySchema.parse(req.query);
  return executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req);
    const { lesson } = await lessonAccess(prisma, user, param(req, 'lessonId'));
    const where: Prisma.LessonDiscussionWhereInput = {
      lessonId: lesson.id,
      deletedAt: null,
      ...(q.mine === 'true' ? { createdById: user.id } : {}),
      ...(q.status === 'answered' ? { answeredAt: { not: null } } : q.status === 'unanswered' ? { answeredAt: null } : {}),
      ...(q.search ? { title: { contains: q.search, mode: 'insensitive' } } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.lessonDiscussion.findMany({
        where,
        include: questionInclude,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.lessonDiscussion.count({ where }),
    ]);
    return {
      items: rows.map(r => questionSummary(r, user.id)),
      pagination: { page: q.page, limit: q.limit, total, hasMore: q.page * q.limit < total },
    };
  }, 'List lesson questions');
};

const askQuestion = (req: Request) => {
  const input = QuestionSchema.parse(req.body ?? {});
  return executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req);
    const { lesson, course } = await lessonAccess(prisma, user, param(req, 'lessonId'));
    const recent = await prisma.lessonDiscussion.count({
      where: { createdById: user.id, createdAt: { gt: new Date(Date.now() - 60 * 60 * 1000) } },
    });
    if (recent >= 20) {throw new AppError('You have asked a lot of questions in the last hour. Try again later.', 429);}
    const created = await prisma.$transaction(async tx => {
      const discussion = await tx.lessonDiscussion.create({
        data: { lessonId: lesson.id, createdById: user.id, title: input.title },
      });
      await tx.lessonComment.create({
        data: { discussionId: discussion.id, authorId: user.id, content: input.body },
      });
      return tx.lessonDiscussion.findUniqueOrThrow({ where: { id: discussion.id }, include: questionInclude });
    });
    const staff = await staffIds(prisma, course);
    staff.delete(user.id);
    for (const userId of staff) {
      void notify({
        userId,
        type: 'COURSE_UPDATE',
        title: 'New question in your course',
        message: `${displayName(user)} asked "${input.title}" on ${lesson.title}.`,
        actorId: user.id,
        entityType: 'LESSON_QUESTION',
        entityId: created.id,
        actionUrl: '/dashboard/instructor/questions',
      });
    }
    return questionSummary(created, user.id);
  }, 'Ask lesson question');
};

const loadQuestion = async (tx: Prisma.TransactionClient, req: Request) => {
  const user = await currentUser(tx, req);
  const discussion = await tx.lessonDiscussion.findFirst({
    where: { id: param(req, 'questionId'), deletedAt: null },
    select: { id: true, lessonId: true, createdById: true, title: true, answeredAt: true },
  });
  if (!discussion) {throw new AppError('Question not found.', 404);}
  const access = await lessonAccess(tx, user, discussion.lessonId);
  return { user, discussion, ...access };
};

const getQuestion = (req: Request) =>
  executeDbOperation(async prisma => {
    const { user, discussion, course, lesson, role } = await loadQuestion(prisma, req);
    const [row, comments, staff] = await Promise.all([
      prisma.lessonDiscussion.findUniqueOrThrow({ where: { id: discussion.id }, include: questionInclude }),
      prisma.lessonComment.findMany({
        where: { discussionId: discussion.id },
        orderBy: { createdAt: 'asc' },
        select: commentSelect,
        take: 500,
      }),
      staffIds(prisma, course),
    ]);
    return {
      ...questionSummary(row, user.id),
      lesson,
      course: { id: course.id, title: course.title },
      canModerate: role !== 'student',
      rootCommentId: comments[0]?.id ?? null,
      // The first comment is the question itself.
      replies: comments.slice(1).map(c => commentView(c, staff, user.id)),
    };
  }, 'Get lesson question');

const reply = (req: Request) => {
  const input = ReplySchema.parse(req.body ?? {});
  return executeDbOperation(async prisma => {
    const { user, discussion, course, lesson } = await loadQuestion(prisma, req);
    const root = await prisma.lessonComment.findFirst({
      where: { discussionId: discussion.id, parentCommentId: null },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    const staff = await staffIds(prisma, course);
    const comment = await prisma.lessonComment.create({
      data: { discussionId: discussion.id, authorId: user.id, content: input.body, parentCommentId: root?.id ?? null },
      select: commentSelect,
    });
    await prisma.lessonDiscussion.update({
      where: { id: discussion.id },
      data: staff.has(user.id) && !discussion.answeredAt ? { answeredAt: new Date() } : { updatedAt: new Date() },
    });
    if (discussion.createdById !== user.id) {
      void notify({
        userId: discussion.createdById,
        type: 'COURSE_UPDATE',
        title: staff.has(user.id) ? 'Your instructor answered your question' : 'New reply to your question',
        message: `${displayName(user)} replied to "${discussion.title ?? 'your question'}" on ${lesson.title}.`,
        actorId: user.id,
        entityType: 'LESSON_QUESTION',
        entityId: discussion.id,
        actionUrl: `/watch-video/${course.id}`,
      });
    }
    return commentView(comment, staff, user.id);
  }, 'Reply to lesson question');
};

const editComment = (req: Request) => {
  const input = ReplySchema.parse(req.body ?? {});
  return executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req);
    const comment = await prisma.lessonComment.findFirst({
      where: { id: param(req, 'commentId'), authorId: user.id, isDeleted: false },
      select: { id: true },
    });
    if (!comment) {throw new AppError('Reply not found.', 404);}
    await prisma.lessonComment.update({ where: { id: comment.id }, data: { content: input.body, isEdited: true } });
    return { id: comment.id, body: input.body, edited: true };
  }, 'Edit lesson comment');
};

/** Authors can delete their own text; instructors and admins can delete any in their course. */
const deleteComment = (req: Request) =>
  executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req);
    const comment = await prisma.lessonComment.findFirst({
      where: { id: param(req, 'commentId'), isDeleted: false },
      select: { id: true, authorId: true, parentCommentId: true, discussion: { select: { id: true, lessonId: true } } },
    });
    if (!comment) {throw new AppError('Reply not found.', 404);}
    const { role } = await lessonAccess(prisma, user, comment.discussion.lessonId);
    if (comment.authorId !== user.id && role === 'student') {throw new AppError('You can only delete your own posts.', 403);}
    await prisma.lessonComment.update({
      where: { id: comment.id },
      data: { isDeleted: true, deletedAt: new Date() },
    });
    // Deleting the question text removes the whole question from the list.
    if (!comment.parentCommentId) {
      await prisma.lessonDiscussion.update({ where: { id: comment.discussion.id }, data: { deletedAt: new Date() } });
    }
    return { id: comment.id };
  }, 'Delete lesson comment');

/** Instructor inbox: questions across every course they teach. */
const instructorQuestions = (req: Request) => {
  const q = PageQuerySchema.parse(req.query);
  return executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req);
    const profileId = user.instructorProfile?.id;
    if (!profileId) {throw new AppError('An instructor account is required.', 403);}
    const where: Prisma.LessonDiscussionWhereInput = {
      deletedAt: null,
      lesson: {
        deletedAt: null,
        module: {
          deletedAt: null,
          course: {
            deletedAt: null,
            OR: [{ createdById: profileId }, { courseInstructors: { some: { instructorId: profileId } } }],
          },
        },
      },
      ...(q.status === 'answered' ? { answeredAt: { not: null } } : q.status === 'unanswered' ? { answeredAt: null } : {}),
      ...(q.search ? { title: { contains: q.search, mode: 'insensitive' } } : {}),
    };
    const [rows, total, unanswered] = await Promise.all([
      prisma.lessonDiscussion.findMany({
        where,
        include: {
          ...questionInclude,
          lesson: { select: { id: true, title: true, module: { select: { course: { select: { id: true, title: true } } } } } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.lessonDiscussion.count({ where }),
      prisma.lessonDiscussion.count({ where: { ...where, answeredAt: null } }),
    ]);
    return {
      items: rows.map(r => ({
        ...questionSummary(r, user.id),
        lesson: { id: r.lesson.id, title: r.lesson.title },
        course: r.lesson.module.course,
      })),
      unanswered,
      pagination: { page: q.page, limit: q.limit, total, hasMore: q.page * q.limit < total },
    };
  }, 'Instructor lesson questions');
};

// ─── Certificates ────────────────────────────────────────────────────────

const certificateView = (c: {
  id: string;
  certificateHash: string;
  certificateUrl: string;
  issuedAt: Date;
  revoked: boolean;
  revokedReason: string | null;
  studentName: string | null;
  courseTitle: string | null;
  instructorName: string | null;
}) => ({
  id: c.id,
  code: c.certificateHash,
  url: c.certificateUrl,
  issuedAt: c.issuedAt,
  revoked: c.revoked,
  revokedReason: c.revoked ? c.revokedReason : null,
  studentName: c.studentName,
  courseTitle: c.courseTitle,
  instructorName: c.instructorName,
});

/** Issues (or returns) the certificate once every lesson is finished. */
const claimCertificate = (req: Request) =>
  executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req);
    const courseId = param(req, 'courseId');
    const enrollment = await prisma.enrollment.findFirst({
      where: { userId: user.id, courseId, status: { in: ['ACTIVE', 'COMPLETED'] }, deletedAt: null },
      select: {
        id: true,
        certificate: true,
        course: { select: { title: true, createdBy: { select: { displayName: true } } } },
      },
    });
    if (!enrollment) {throw new AppError('You are not enrolled in this course.', 403);}
    if (enrollment.certificate) {
      if (enrollment.certificate.revoked) {
        throw new AppError('Your certificate for this course was revoked. Contact support for help.', 403);
      }
      return certificateView(enrollment.certificate);
    }
    const progress = await syncEnrollmentProgress(prisma, user.id, courseId);
    if (!progress?.complete) {
      throw new AppError(
        `Finish every lesson to get your certificate. You have completed ${progress?.done ?? 0} of ${progress?.total ?? 0}.`,
        409
      );
    }
    const code = randomBytes(8).toString('hex').toUpperCase();
    const certificate = await prisma.certificate.create({
      data: {
        enrollmentId: enrollment.id,
        certificateHash: code,
        certificateUrl: `/certificates/${code}`,
        studentName: displayName(user),
        courseTitle: enrollment.course.title,
        instructorName: enrollment.course.createdBy?.displayName ?? null,
      },
    });
    void notify({
      userId: user.id,
      type: 'COURSE_UPDATE',
      title: 'Your certificate is ready',
      message: `Congratulations on finishing ${enrollment.course.title}.`,
      entityType: 'CERTIFICATE',
      entityId: certificate.id,
      actionUrl: certificate.certificateUrl,
    });
    return certificateView(certificate);
  }, 'Claim certificate');

const myCertificates = (req: Request) =>
  executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req);
    const rows = await prisma.certificate.findMany({
      where: { enrollment: { userId: user.id } },
      include: { enrollment: { select: { courseId: true, course: { select: { thumbnailUrl: true } } } } },
      orderBy: { issuedAt: 'desc' },
    });
    return rows.map(r => ({ ...certificateView(r), courseId: r.enrollment.courseId, thumbnailUrl: r.enrollment.course.thumbnailUrl }));
  }, 'My certificates');

/** Course progress for the learner, so the player can offer the certificate. */
const courseProgress = (req: Request) =>
  executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req);
    const courseId = param(req, 'courseId');
    const course = await prisma.course.findFirst({
      where: { id: courseId, deletedAt: null },
      select: { id: true, createdById: true, courseInstructors: { select: { instructorId: true } } },
    });
    if (!course) {throw new AppError('Course not found.', 404);}
    if ((await courseRole(prisma, user, course)) !== 'student') {
      return { total: 0, done: 0, percent: 0, complete: false, certificate: null };
    }
    const progress = await syncEnrollmentProgress(prisma, user.id, courseId);
    const cert = await prisma.certificate.findFirst({ where: { enrollment: { userId: user.id, courseId } } });
    return { ...(progress ?? { total: 0, done: 0, percent: 0, complete: false }), certificate: cert ? certificateView(cert) : null };
  }, 'Course progress');

/** Public check that a certificate is genuine. */
const verifyCertificate = (req: Request) => {
  const code = String(req.params.code ?? '').toUpperCase();
  if (!/^[0-9A-F]{16}$/.test(code)) {throw new AppError('Certificate not found.', 404);}
  return executeDbOperation(async prisma => {
    const c = await prisma.certificate.findUnique({ where: { certificateHash: code } });
    if (!c) {throw new AppError('Certificate not found.', 404);}
    return certificateView(c);
  }, 'Verify certificate');
};

const requireAdminUser = async (tx: Prisma.TransactionClient, req: Request) => {
  const user = await currentUser(tx, req);
  if (!user.assignedRole.some(r => ['ADMIN', 'SUPERADMIN'].includes(String(r.role)))) {
    throw new AppError('Admin access required.', 403);
  }
  return user;
};

const adminCertificates = (req: Request) => {
  const q = PageQuerySchema.parse(req.query);
  return executeDbOperation(async prisma => {
    await requireAdminUser(prisma, req);
    const where: Prisma.CertificateWhereInput = q.search
      ? {
          OR: [
            { certificateHash: { contains: q.search.toUpperCase() } },
            { studentName: { contains: q.search, mode: 'insensitive' } },
            { courseTitle: { contains: q.search, mode: 'insensitive' } },
          ],
        }
      : {};
    const [rows, total] = await Promise.all([
      prisma.certificate.findMany({ where, orderBy: { issuedAt: 'desc' }, skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.certificate.count({ where }),
    ]);
    return {
      items: rows.map(certificateView),
      pagination: { page: q.page, limit: q.limit, total, hasMore: q.page * q.limit < total },
    };
  }, 'Admin certificates');
};

const adminSetCertificate = (req: Request) => {
  const input = RevokeSchema.parse(req.body ?? {});
  return executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const admin = await requireAdminUser(tx, req);
        const id = param(req, 'certificateId');
        const before = await tx.certificate.findUnique({ where: { id } });
        if (!before) {throw new AppError('Certificate not found.', 404);}
        const saved = await tx.certificate.update({
          where: { id },
          data:
            input.action === 'revoke'
              ? { revoked: true, revokedReason: input.reason ?? null, revokedAt: new Date() }
              : { revoked: false, revokedReason: null, revokedAt: null },
        });
        await tx.auditLog.create({
          data: {
            userId: admin.id,
            action: input.action === 'revoke' ? 'CERTIFICATE_REVOKED' : 'CERTIFICATE_RESTORED',
            entityType: 'CERTIFICATE',
            entityId: id,
            changesBefore: { revoked: before.revoked, revokedReason: before.revokedReason },
            changesAfter: { revoked: saved.revoked, revokedReason: saved.revokedReason },
          },
        });
        return certificateView(saved);
      }),
    'Admin set certificate'
  );
};

export const learningService = {
  listNotes,
  createNote,
  updateNote,
  deleteNote,
  listQuestions,
  askQuestion,
  getQuestion,
  reply,
  editComment,
  deleteComment,
  instructorQuestions,
  claimCertificate,
  myCertificates,
  courseProgress,
  verifyCertificate,
  adminCertificates,
  adminSetCertificate,
};
