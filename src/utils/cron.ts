import cron from 'node-cron';
import { releaseMaturedEarnings } from '../modules/finance/finance.service.js';
import { recomputeInstructorTiers } from '../modules/gamification/gamification.service.js';

// Independent job: an EPS/courier failure must not prevent balance maturity.
cron.schedule('* * * * *', () => {
  runCronDbOperation(prisma => releaseMaturedEarnings(prisma), 'Release held earnings').catch(error => console.error('Finance maturity job failed', error));
}, { timezone: 'Asia/Dhaka' });
import { connectCronDatabase, disconnectCronDatabase } from '../config/cronDatabase.js';
import { orderService } from '../modules/order/order.service.js';

let isRunning = false;

const runCronDbOperation = async <T>(
  operation: (prisma: Awaited<ReturnType<typeof connectCronDatabase>>) => Promise<T>,
  operationName?: string
): Promise<T> => {
  const prisma = await connectCronDatabase();

  try {
    return await operation(prisma);
  } catch (error) {
    console.error(`❌ Cron DB Error (${operationName}):`, error);
    throw error;
  }
};

// Every minute
cron.schedule(
  '* * * * *',
  async () => {
    if (isRunning) {
      console.warn('⏳ Cron skipped (previous job still running)');
      return;
    }

    isRunning = true;
    try {
      const now = new Date();
      const updateCourse = await runCronDbOperation(async prisma => {
        return await prisma.course.updateMany({
          where: {
            discountEndDate: { lte: now },
            deletedAt: null,
          },
          data: {
            isDiscountActive: false,
            discountEndDate: null,
            discountPercent: null,
            discountPrice: null,
          },
        });
      }, 'Updating Course Discount End function');
      console.log(`Updated ${updateCourse.count} course for discountPrice and DiscountEnd date.`);

      // EPS documents browser return URLs rather than a server webhook. Reconcile
      // pending transactions before expiring their stock reservations so a paid
      // order is completed even if the customer closes the return page.
      await orderService.reconcilePendingEPSPayments();

      const expiredOrders = await runCronDbOperation(prisma =>
        prisma.order.findMany({
          where: {
            status: 'PENDING',
            stockReservationExpiresAt: { lte: now },
          },
          select: {
            id: true,
            orderItems: {
              where: { format: 'PHYSICAL' },
              select: { bookId: true, productId: true, quantity: true },
            },
          },
          take: 100,
        })
      );

      for (const order of expiredOrders) {
        await runCronDbOperation(prisma =>
          prisma.$transaction(async tx => {
            const claimed = await tx.order.updateMany({
              where: {
                id: order.id,
                status: 'PENDING',
                stockReservationExpiresAt: { lte: now },
              },
              data: { status: 'CANCELLED', stockReservationExpiresAt: null },
            });
            if (claimed.count !== 1) {
              return;
            }
            for (const item of order.orderItems) {
              if (item.productId) await tx.product.update({ where: { id: item.productId }, data: { stock: { increment: item.quantity } } });
              if (item.bookId) {
                await tx.book.update({
                  where: { id: item.bookId },
                  data: { stock: { increment: item.quantity } },
                });
              }
            }
          })
        );
      }
    } catch (error) {
      console.error('❌ Cron job failed (Update course for discount manage):', error);
    } finally {
      isRunning = false;
    }
  },
  {
    timezone: 'Asia/Dhaka',
  }
);

// Every hour
cron.schedule('0 * * * *', async () => {
  try {
    const deletedToken = await runCronDbOperation(async prisma => {
      return await prisma.refreshToken.deleteMany({
        where: {
          expiresAt: {
            lt: new Date(),
          },
        },
      });
    });
    console.log(`Deleted ${deletedToken.count} expired refresh tokens.`);
  } catch (err) {
    console.error('❌ Cron job failed (delete refresh tokens):', err);
  }
});

// Every 6 hours
cron.schedule('0 */6 * * *', () => {
  '';
});

// Daily at 3 AM: refresh instructor Gold/Platinum tiers from the latest numbers.
cron.schedule('0 3 * * *', () => {
  runCronDbOperation(prisma => recomputeInstructorTiers(prisma), 'Recompute instructor tiers')
    .then(result => console.log(`Instructor tiers: ${result.changed} of ${result.instructors} changed.`))
    .catch(error => console.error('Instructor tier job failed', error));
}, { timezone: 'Asia/Dhaka' });

// Every Sunday at 2 AM
cron.schedule('0 2 * * 0', () => {
  '';
});

const shutdown = (): void => {
  console.log('🛑 Cron process shutting down...');
  disconnectCronDatabase()
    .catch(err => {
      console.error('❌ Error during cron DB shutdown:', err);
    })
    .finally(() => {
      process.exit(0);
    });
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

process.on('uncaughtException', err => {
  console.error('❌ Uncaught cron error:', err);
});

process.on('unhandledRejection', err => {
  console.error('❌ Unhandled cron rejection:', err);
});
