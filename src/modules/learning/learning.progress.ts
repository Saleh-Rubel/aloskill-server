/* eslint-disable @typescript-eslint/explicit-function-return-type */
import type { Prisma } from '../../generated/client.js';

/**
 * Recomputes a student's course progress from finished lessons and stores it
 * on the enrollment. At 100% an active enrollment becomes COMPLETED, which
 * makes the student eligible for a certificate.
 */
export async function syncEnrollmentProgress(tx: Prisma.TransactionClient, userId: string, courseId: string) {
  const lessonWhere: Prisma.LessonWhereInput = {
    deletedAt: null,
    module: { courseId, deletedAt: null },
  };
  const [total, done, enrollment] = await Promise.all([
    tx.lesson.count({ where: lessonWhere }),
    tx.lessonProgress.count({ where: { userId, courseId, completed: true, lesson: lessonWhere } }),
    tx.enrollment.findUnique({
      where: { userId_courseId: { userId, courseId } },
      select: { id: true, status: true, completedAt: true },
    }),
  ]);
  if (!enrollment || total === 0) {return null;}
  const percent = Math.min(100, Math.round((done / total) * 10000) / 100);
  const complete = done >= total;
  await tx.enrollment.update({
    where: { id: enrollment.id },
    data: {
      progress: percent,
      ...(complete && enrollment.status === 'ACTIVE' ? { status: 'COMPLETED' } : {}),
      ...(complete && !enrollment.completedAt ? { completedAt: new Date() } : {}),
    },
  });
  return { total, done, percent, complete };
}
