/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import type { Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';

/** Zero-price orders have an order record and entitlements, but no payment or sale income. */
export async function completeNoPaymentOrder(tx: Prisma.TransactionClient, orderId: string) {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { orderItems: true },
  });
  if (!order.totalAmount.isZero()) {
    throw new AppError('Only a zero-total order can complete without payment.', 409);
  }
  if (order.financeSettledAt) {
    return order;
  }
  for (const item of order.orderItems) {
    if (item.courseId) {
      const previous = await tx.enrollment.findUnique({
        where: {
          userId_courseId: { userId: order.userId, courseId: item.courseId },
        },
      });
      const course = await tx.course.findUniqueOrThrow({
        where: { id: item.courseId },
        select: { originalPrice: true, createdById: true },
      });
      await tx.enrollment.upsert({
        where: {
          userId_courseId: { userId: order.userId, courseId: item.courseId },
        },
        create: {
          userId: order.userId,
          courseId: item.courseId,
          pricePaid: 0,
          originalPriceAtTime: course.originalPrice,
          status: 'ACTIVE',
        },
        update: {
          status: 'ACTIVE',
          deletedAt: null,
          pricePaid: 0,
          originalPriceAtTime: course.originalPrice,
          refundedAt: null,
          refundAmount: null,
          refundReason: null,
        },
      });
      if (!previous) {
        await tx.course.update({
          where: { id: item.courseId },
          data: { enrollmentCount: { increment: 1 } },
        });
        if (course.createdById) {
          await tx.instructorProfile.update({
            where: { id: course.createdById },
            data: { totalStudents: { increment: 1 } },
          });
        }
      }
      await tx.wishlist.deleteMany({
        where: { userId: order.userId, courseId: item.courseId },
      });
    }
    if (item.bookId) {
      await tx.wishlist.deleteMany({
        where: { userId: order.userId, bookId: item.bookId },
      });
    }
  }
  await tx.orderItem.updateMany({
    where: { orderId },
    data: { status: 'COMPLETED' },
  });
  return tx.order.update({
    where: { id: orderId },
    data: {
      status: 'PAID',
      provider: 'NO_PAYMENT_REQUIRED',
      paymentMethod: 'NO_PAYMENT_REQUIRED',
      stockReservationExpiresAt: null,
      financeSettledAt: new Date(),
      checkoutResult: {
        orderId,
        paymentType: 'NO_PAYMENT_REQUIRED',
        paymentRequired: false,
        confirmationUrl: `/checkout/complete/${orderId}`,
      },
    },
  });
}
