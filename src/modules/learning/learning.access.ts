/* eslint-disable @typescript-eslint/explicit-function-return-type */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import type { Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';

export const personSelect = {
  id: true,
  email: true,
  avatarUrl: true,
  studentProfile: { select: { displayName: true } },
  instructorProfile: { select: { id: true, displayName: true } },
} satisfies Prisma.UserSelect;

export type Person = Prisma.UserGetPayload<{ select: typeof personSelect }>;

export const displayName = (u: Pick<Person, 'email' | 'studentProfile' | 'instructorProfile'>) =>
  u.studentProfile?.displayName ?? u.instructorProfile?.displayName ?? u.email.split('@')[0];

export const publicPerson = (u: Person) => ({ id: u.id, name: displayName(u), avatarUrl: u.avatarUrl });

/** The signed-in user, or 401. */
export async function currentUser(tx: Prisma.TransactionClient, req: { user?: { id?: string; email?: string } }) {
  const email = req.user?.email;
  if (!email) {throw new AppError('Please sign in.', 401);}
  const user = await tx.user.findUnique({
    where: { email, deletedAt: null },
    select: { ...personSelect, status: true, assignedRole: { select: { role: true } } },
  });
  if (!user || user.status === 'SUSPENDED') {throw new AppError('Please sign in.', 401);}
  return user;
}

export type LearningRole = 'student' | 'instructor' | 'admin';

/**
 * Who may use a lesson's notes and Q&A: enrolled students, the course's
 * instructors, and admins. Returns the lesson, its course and the role.
 */
export async function lessonAccess(
  tx: Prisma.TransactionClient,
  user: Awaited<ReturnType<typeof currentUser>>,
  lessonId: string
) {
  const lesson = await tx.lesson.findFirst({
    where: { id: lessonId, deletedAt: null, module: { deletedAt: null, course: { deletedAt: null } } },
    select: {
      id: true,
      title: true,
      module: {
        select: {
          course: {
            select: {
              id: true,
              title: true,
              createdById: true,
              courseInstructors: { select: { instructorId: true } },
            },
          },
        },
      },
    },
  });
  if (!lesson) {throw new AppError('Lesson not found.', 404);}
  const course = lesson.module.course;
  const role = await courseRole(tx, user, course);
  if (!role) {throw new AppError('Enroll in this course to use its notes and Q&A.', 403);}
  return { lesson: { id: lesson.id, title: lesson.title }, course, role };
}

export async function courseRole(
  tx: Prisma.TransactionClient,
  user: Awaited<ReturnType<typeof currentUser>>,
  course: { id: string; createdById: string | null; courseInstructors: { instructorId: string }[] }
): Promise<LearningRole | null> {
  if (user.assignedRole.some(r => ['ADMIN', 'SUPERADMIN'].includes(String(r.role)))) {return 'admin';}
  const profileId = user.instructorProfile?.id;
  if (profileId && (course.createdById === profileId || course.courseInstructors.some(i => i.instructorId === profileId))) {
    return 'instructor';
  }
  const enrolled = await tx.enrollment.findFirst({
    where: { userId: user.id, courseId: course.id, status: { in: ['ACTIVE', 'COMPLETED'] }, deletedAt: null },
    select: { id: true },
  });
  return enrolled ? 'student' : null;
}
