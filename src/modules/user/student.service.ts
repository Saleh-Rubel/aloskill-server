/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { type Request } from 'express';
import { executeDbOperation } from '../../config/database.js';
import { BookStatus, CourseStatus, UserStatus } from '../../generated/client.js';
import {
  AppError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../middleware/errorHandler.js';
import { hash, verifyHash } from '../../utils/hashing.js';
import { decryptPhoneNumber, encryptPhoneNumber } from '../../utils/phoneNumber.js';

type DatabaseClient = Parameters<Parameters<typeof executeDbOperation>[0]>[0];

/**
 * executeDbOperation wraps every thrown error in a generic 500 DatabaseQueryError.
 * Unwrap our own AppErrors so the client gets the intended 400/401/404 and message.
 */
const db = async <T>(
  operation: (prisma: DatabaseClient) => Promise<T>,
  name: string
): Promise<T> => {
  try {
    return await executeDbOperation(operation, name);
  } catch (error) {
    const cause = (error as { cause?: unknown }).cause;
    if (cause instanceof AppError) {
      throw cause;
    }
    throw error;
  }
};

/** Resolves the active, non-deleted user behind the access token. */
const currentUserId = async (prisma: DatabaseClient, req: Request): Promise<string> => {
  const authUser = req.user as { id?: string; email?: string } | undefined;
  if (!authUser?.id && !authUser?.email) {
    throw new UnauthorizedError('Unauthorized: user not authenticated.');
  }

  const user = await prisma.user.findFirst({
    where: {
      ...(authUser.id ? { id: authUser.id } : { email: authUser.email }),
      deletedAt: null,
      status: UserStatus.ACTIVE,
    },
    select: { id: true },
  });
  if (!user) {
    throw new UnauthorizedError('Unauthorized: user not found.');
  }
  return user.id;
};

// ─── Wishlist ────────────────────────────────────────────────────────────────

const wishlistSelect = {
  id: true,
  createdAt: true,
  course: {
    select: {
      id: true,
      title: true,
      thumbnailUrl: true,
      originalPrice: true,
      discountPrice: true,
      ratingAverage: true,
      createdBy: { select: { displayName: true } },
    },
  },
  book: {
    select: {
      id: true,
      title: true,
      author: true,
      coverImage: true,
      formats: true,
      physicalRegularPrice: true,
      physicalSalePrice: true,
      digitalRegularPrice: true,
      digitalSalePrice: true,
    },
  },
} as const;

const toNumber = (value: { toString(): string } | null | undefined) =>
  value === null || value === undefined ? null : Number(value.toString());

const getMyWishlist = (req: Request) =>
  db(async prisma => {
    const userId = await currentUserId(prisma, req);
    const items = await prisma.wishlist.findMany({
      where: {
        userId,
        // Hide items whose course/book has since been unpublished or deleted.
        OR: [
          { course: { status: CourseStatus.PUBLISHED, deletedAt: null } },
          { book: { status: BookStatus.APPROVED, deletedAt: null } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      select: wishlistSelect,
    });

    return items.map(item => ({
      id: item.id,
      createdAt: item.createdAt,
      course: item.course
        ? {
            ...item.course,
            originalPrice: Number(item.course.originalPrice),
            discountPrice: toNumber(item.course.discountPrice),
            ratingAverage: toNumber(item.course.ratingAverage) ?? 0,
          }
        : null,
      book: item.book
        ? {
            ...item.book,
            physicalRegularPrice: toNumber(item.book.physicalRegularPrice),
            physicalSalePrice: toNumber(item.book.physicalSalePrice),
            digitalRegularPrice: toNumber(item.book.digitalRegularPrice),
            digitalSalePrice: toNumber(item.book.digitalSalePrice),
          }
        : null,
    }));
  }, 'Get my wishlist');

/**
 * Toggles a course or book in the wishlist.
 * Returns `{ wishlisted: true }` when added and `{ wishlisted: false }` when removed.
 */
const toggleWishlist = (req: Request) =>
  db(async prisma => {
    const userId = await currentUserId(prisma, req);
    const { courseId, bookId } = req.body as { courseId?: string; bookId?: string };

    return prisma.$transaction(async tx => {
      if (courseId) {
        const course = await tx.course.findFirst({
          where: { id: courseId, status: CourseStatus.PUBLISHED, deletedAt: null },
          select: { id: true },
        });
        if (!course) {
          throw new NotFoundError('Course not found.');
        }
      } else if (bookId) {
        const book = await tx.book.findFirst({
          where: { id: bookId, status: BookStatus.APPROVED, deletedAt: null },
          select: { id: true },
        });
        if (!book) {
          throw new NotFoundError('Book not found.');
        }
      }

      const where = courseId ? { userId, courseId } : { userId, bookId };
      const existing = await tx.wishlist.findFirst({ where, select: { id: true } });

      if (existing) {
        await tx.wishlist.delete({ where: { id: existing.id } });
        await tx.user.update({
          where: { id: userId },
          data: { wishlistsCount: { decrement: 1 } },
        });
        return { wishlisted: false };
      }

      await tx.wishlist.create({
        data: courseId ? { userId, courseId } : { userId, bookId: bookId as string },
      });
      await tx.user.update({
        where: { id: userId },
        data: { wishlistsCount: { increment: 1 } },
      });
      return { wishlisted: true };
    });
  }, 'Toggle wishlist');

const removeWishlistItem = (req: Request) =>
  db(async prisma => {
    const userId = await currentUserId(prisma, req);
    const id = String(req.params.id);

    return prisma.$transaction(async tx => {
      // Scoped by userId so a student can never delete someone else's item.
      const deleted = await tx.wishlist.deleteMany({ where: { id, userId } });
      if (deleted.count === 0) {
        throw new NotFoundError('Wishlist item not found.');
      }
      await tx.user.update({
        where: { id: userId },
        data: { wishlistsCount: { decrement: 1 } },
      });
      return { removed: true };
    });
  }, 'Remove wishlist item');

// ─── Settings ────────────────────────────────────────────────────────────────

const getStudentSettings = (req: Request) =>
  db(async prisma => {
    const userId = await currentUserId(prisma, req);
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        avatarUrl: true,
        studentProfile: {
          select: { displayName: true, encryptedPhone: true, gender: true, bio: true },
        },
      },
    });

    if (!user?.studentProfile) {
      throw new NotFoundError('Student profile not found.');
    }

    // Phone and gender are optional (one-tap Google sign-up); null means "not set yet".
    let phoneNumber: string | null = null;
    if (user.studentProfile.encryptedPhone) {
      try {
        phoneNumber = decryptPhoneNumber(user.studentProfile.encryptedPhone);
      } catch {
        phoneNumber = null;
      }
    }

    return {
      id: user.id,
      email: user.email,
      avatarUrl: user.avatarUrl,
      displayName: user.studentProfile.displayName,
      phoneNumber,
      gender: user.studentProfile.gender,
      bio: user.studentProfile.bio ?? '',
    };
  }, 'Get student settings');

const updateStudentSettings = async (req: Request) => {
  const data = req.body as {
    displayName?: string;
    phoneNumber?: string;
    gender?: 'MALE' | 'FEMALE';
    bio?: string | null;
    avatarUrl?: string | null;
  };

  await db(async prisma => {
    const userId = await currentUserId(prisma, req);
    await prisma.$transaction(async tx => {
      const profile = await tx.studentProfile.findUnique({
        where: { userId },
        select: { id: true },
      });
      if (!profile) {
        throw new NotFoundError('Student profile not found.');
      }

      const phone = data.phoneNumber?.trim();
      await tx.studentProfile.update({
        where: { id: profile.id },
        data: {
          ...(data.displayName !== undefined ? { displayName: data.displayName.trim() } : {}),
          ...(data.gender !== undefined ? { gender: data.gender } : {}),
          ...(data.bio !== undefined ? { bio: data.bio?.trim() ? data.bio.trim() : null } : {}),
          ...(phone
            ? { encryptedPhone: encryptPhoneNumber(phone), phoneLastFour: phone.slice(-4) }
            : {}),
        },
      });

      if (data.avatarUrl !== undefined) {
        await tx.user.update({ where: { id: userId }, data: { avatarUrl: data.avatarUrl } });
      }
    });
  }, 'Update student settings');

  return getStudentSettings(req);
};

const changePassword = (req: Request) =>
  db(async prisma => {
    const userId = await currentUserId(prisma, req);
    const { currentPassword, newPassword } = req.body as {
      currentPassword: string;
      newPassword: string;
    };

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { password: true },
    });
    if (!user?.password) {
      throw new ValidationError(
        'This account signs in with Google and has no password. Use "Forgot password" to set one.'
      );
    }

    const matches = await verifyHash(currentPassword, user.password);
    if (!matches) {
      throw new ValidationError('Current password is incorrect.');
    }
    if (await verifyHash(newPassword, user.password)) {
      throw new ValidationError('New password must be different from the current password.');
    }

    await prisma.user.update({
      where: { id: userId },
      data: { password: await hash(newPassword), passwordChangedAt: new Date() },
    });

    await prisma.auditLog.create({
      data: {
        userId,
        action: 'PASSWORD_CHANGED',
        entityType: 'USER',
        entityId: userId,
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
      },
    });

    return { changed: true };
  }, 'Change password');

export const studentService = {
  getMyWishlist,
  toggleWishlist,
  removeWishlistItem,
  getStudentSettings,
  updateStudentSettings,
  changePassword,
};
