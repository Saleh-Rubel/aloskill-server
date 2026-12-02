import type { Prisma, InstructorProfile, PlatformSettings } from "../../generated/client.js";
import { AppError } from "../../middleware/errorHandler.js";
import { effectiveCoursePrice } from "../order/checkout.pricing.js";
import { money, scaled, splitSale } from "./finance.math.js";

/** Same rounding, commission hierarchy and fee calculation as the sale ledger. */
export async function instructorCatalog(
  tx: Prisma.TransactionClient,
  userId: string,
  profile: InstructorProfile,
  settings: PlatformSettings,
  type: unknown,
) {
  if (!["course", "book", "product"].includes(String(type))) throw new AppError("Choose course, book or product.", 400);
  const price = (label: string, value: unknown, approved: boolean, rate: unknown) => {
    if (!approved || value === null || value === undefined) return {
      label, approvedPrice: null, commissionRate: null, commissionAmount: null, platformFeeAmount: null, expectedEarning: null,
    };
    const net = scaled(String(value));
    const split = splitSale(net, rate, settings.coursePlatformFeeType, settings.coursePlatformFeeValue, type === "course");
    return { label, approvedPrice: money(net), commissionRate: String(rate),
      commissionAmount: money(split.commissionAmount), platformFeeAmount: money(split.platformFeeAmount), expectedEarning: money(split.instructorEarning) };
  };
  if (type === "course") {
    const courses = await tx.course.findMany({ where: { createdById: profile.id, deletedAt: null }, orderBy: { createdAt: "desc" }, select: { id: true, title: true, status: true, commissionRate: true, originalPrice: true, discountPrice: true, isDiscountActive: true, discountEndDate: true } });
    return courses.map(course => ({ id: course.id, title: course.title, status: course.status,
      prices: [price("Per enrollment", effectiveCoursePrice(course), course.status === "PUBLISHED", course.commissionRate ?? profile.courseCommissionRate ?? settings.globalCourseCommission)] }));
  }
  if (type === "book") {
    const books = await tx.book.findMany({ where: { ownerId: userId, deletedAt: null }, orderBy: { createdAt: "desc" }, select: { id: true, title: true, status: true, commissionRate: true, formats: true, physicalSalePrice: true, physicalRegularPrice: true, digitalSalePrice: true, digitalRegularPrice: true } });
    return books.map(book => {
      const rate = book.commissionRate ?? profile.bookCommissionRate ?? settings.globalBookCommission;
      return { id: book.id, title: book.title, status: book.status, prices: [
        ...(book.formats.includes("HARDCOVER") ? [price("Physical copy", book.physicalSalePrice ?? book.physicalRegularPrice, book.status === "APPROVED", rate)] : []),
        ...(book.formats.includes("E_BOOK") ? [price("Digital copy", book.digitalSalePrice ?? book.digitalRegularPrice, book.status === "APPROVED", rate)] : []),
      ] };
    });
  }
  const products = await tx.product.findMany({ where: { ownerId: userId }, orderBy: { createdAt: "desc" }, select: { id: true, title: true, status: true, commissionRate: true, approvedPrice: true } });
  return products.map(product => ({ id: product.id, title: product.title, status: product.status,
    prices: [price("Per unit", product.approvedPrice, product.status === "APPROVED", product.commissionRate ?? profile.productCommissionRate ?? settings.globalProductCommission)] }));
}
