/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { type Request } from 'express';
import { effectiveCoursePrice } from '../order/checkout.pricing.js';
import { executeDbOperation } from '../../config/database.js';
import { BookStatus, CourseStatus } from '../../generated/browser.js';

const getCartItems = async (req: Request) => {
  const data = req.body as { products?: { productId: string }[]; courses?: string[]; books?: { bookId: string; format: string }[] };

  const responseData = {
    products: [] as any[],
    courses: [] as any[],
    books: [] as any[],
  };

  if (data.products?.length) {
    const products = await executeDbOperation(db => db.product.findMany({
      where: { id: { in: data.products!.map(p => p.productId) }, status: "APPROVED", approvedPrice: { not: null },
        owner: { deletedAt: null, status: "ACTIVE", instructorProfile: { deletedAt: null, status: "APPROVED" } } },
      select: { id: true, title: true, imageUrls: true, category: true, weight: true, stock: true, approvedPrice: true },
    }));
    responseData.products = products.map(({ imageUrls, approvedPrice, ...product }) => ({ ...product, thumbnailUrl: imageUrls[0], approvedPrice: Number(approvedPrice) }));
  }
  if (data.books && data.books.length > 0) {
    const getBookDetails = await executeDbOperation(async prisma => {
      return await prisma.book.findMany({
        where: {
          id: { in: data.books?.map((b: any) => b.bookId) },
          status: BookStatus.APPROVED,
          deletedAt: null,
        },
        select: {
          id: true,
          title: true,
          physicalRegularPrice: true,
          physicalSalePrice: true,
          digitalRegularPrice: true,
          digitalSalePrice: true,
          coverImage: true,
          weight: true,
          stock: true,
          category: {
            select: {
              name: true,
            },
          },
        },
      });
    }, 'Get Specific Book Data for Cart');

    if (getBookDetails && getBookDetails.length > 0) {
      responseData.books = getBookDetails.map(dbBook => {
        return {
          id: dbBook.id,
          title: dbBook.title,
          thumbnailUrl: dbBook.coverImage,
          category: dbBook.category?.name,
          weight: dbBook.weight,
          stock: dbBook.stock,
          physicalRegularPrice: dbBook.physicalRegularPrice,
          physicalSalePrice: dbBook.physicalSalePrice,
          digitalRegularPrice: dbBook.digitalRegularPrice,
          digitalSalePrice: dbBook.digitalSalePrice,
        };
      });
    }
  }

  if (data.courses && data.courses.length > 0) {
    const getCourseDetails = await executeDbOperation(async prisma => {
      return await prisma.course.findMany({
        where: {
          id: { in: data.courses?.map((c: any) => c) },
          status: CourseStatus.PUBLISHED,
          deletedAt: null,
        },
        select: {
          id: true,
          title: true,
          originalPrice: true,
          discountPrice: true,
          isDiscountActive: true,
          discountEndDate: true,
          thumbnailUrl: true,
          category: {
            select: {
              name: true,
            },
          },
        },
      });
    }, 'Get Specific Course Data for Cart');

    if (getCourseDetails && getCourseDetails.length > 0) {
      responseData.courses = getCourseDetails.map(course => ({
        ...course,
        category: course.category?.name,
        originalPrice: Number(course.originalPrice),
        discountPrice: Number(effectiveCoursePrice(course)) < Number(course.originalPrice) ? Number(effectiveCoursePrice(course)) : null,
      }));
    }
  }

  return responseData;
};

export const cartService = {
  getCartItems,
};
