import express, { type Request } from "express";
import { z } from "zod";
import { executeDbOperation, DatabaseQueryError } from "../../config/database.js";
import { Prisma } from "../../generated/client.js";
import { requireAdmin, requireInstructor } from "../../middleware/auth.js";
import { AppError } from "../../middleware/errorHandler.js";
import { generalLimiter } from "../../middleware/security.js";
import catchAsync from "../../utils/asyncHandler.js";
import ResponseHandler from "../../utils/response.js";
import { actor, finalizeCommission } from "../finance/finance.service.js";
import { notificationService } from "../notification/notification.service.js";
import { readPendingChanges, sellableProductWhere, shopDisplayName } from "../seller/seller.logic.js";
import { productCategoryRoutes } from "./product.categories.js";

const decimal = z.number().finite().positive().max(9999999999999.99).multipleOf(0.01);
const submission = z.object({
  title: z.string().trim().min(2).max(200),
  description: z.string().trim().min(10).max(20000),
  category: z.string().trim().min(2).max(100),
  imageUrls: z.array(z.string().url().max(2048).refine(url => /^https?:\/\//i.test(url), "Use an HTTP image URL")).min(1).max(6),
  proposedPrice: decimal,
  weight: z.number().int().min(1).max(100000), // grams; shipping uses kilograms
  relatedCourseId: z.string().uuid().nullable().optional(),
  relatedBookId: z.string().uuid().nullable().optional(),
  status: z.enum(["DRAFT", "PENDING"]),
}).strict();
/** Admin listing a product directly (sold by Aloskill), optionally for a registered maker. */
const adminSubmission = z.object({
  title: z.string().trim().min(2).max(200),
  description: z.string().trim().min(10).max(20000),
  category: z.string().trim().min(2).max(100),
  imageUrls: submission.shape.imageUrls,
  price: decimal,
  weight: z.number().int().min(1).max(100000),
  makerProfileId: z.string().uuid().nullable().optional(),
}).strict();
const review = z.object({
  expectedStatus: z.literal("PENDING").optional(),
  status: z.enum(["APPROVED", "REJECTED", "SUSPENDED"]),
  approvedPrice: decimal.optional(),
  commissionRate: z.number().finite().min(0).max(100).multipleOf(0.01).optional(),
  reviewNote: z.string().trim().max(1000).optional(),
}).strict().refine(data => data.status !== "APPROVED" || data.approvedPrice !== undefined, "Confirm the selling price before approval.");
const receipt = z.object({
  receivedQuantity: z.number().int().min(1).max(1000000),
  damagedQuantity: z.number().int().min(0).default(0),
  note: z.string().trim().max(1000).optional(),
}).strict().refine(data => data.damagedQuantity <= data.receivedQuantity, "Damaged quantity cannot exceed received quantity.");
const pagination = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(["DRAFT", "PENDING", "APPROVED", "REJECTED", "SUSPENDED"]).optional(),
});
const makerSelect = { select: { id: true, displayName: true, slug: true } } as const;
const sellerSelect = { select: { id: true, shopName: true, contactName: true, slug: true, logoUrl: true } } as const;
const publicSelect = {
  id: true, title: true, description: true, category: true, imageUrls: true,
  approvedPrice: true, mrp: true, weight: true, stock: true, relatedCourseId: true, relatedBookId: true,
  bookAuthor: true, bookPublisher: true, isbn: true,
  makerProfile: makerSelect, sellerProfile: sellerSelect,
} satisfies Prisma.ProductSelect;
type PublicRow = Prisma.ProductGetPayload<{ select: typeof publicSelect }>;
/** Adds "Sold by" (the seller's shop name) and drops the seller's private fields. */
const publicView = ({ sellerProfile, ...product }: PublicRow): Omit<PublicRow, "sellerProfile"> & { soldBy: { id: string; name: string; slug: string; logoUrl: string | null } | null } => ({
  ...product,
  soldBy: sellerProfile ? { id: sellerProfile.id, name: shopDisplayName(sellerProfile), slug: sellerProfile.slug, logoUrl: sellerProfile.logoUrl } : null,
});
const publicQuery = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  category: z.string().trim().max(80).optional(),
  q: z.string().trim().max(100).optional(),
});
const transaction = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) =>
  executeDbOperation(db => db.$transaction(work, { timeout: 20000 }), "Product request").catch((error: unknown) => {
    if (error instanceof DatabaseQueryError && error.cause instanceof AppError) throw error.cause;
    throw error;
  });
const record = (tx: Prisma.TransactionClient, userId: string, id: string, action: string, data: unknown) =>
  tx.auditLog.create({ data: { userId, entityId: id, entityType: "PRODUCT", action,
    changesAfter: JSON.parse(JSON.stringify(data)) } });
async function lockProduct(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM products WHERE id = ${id} FOR UPDATE`;
  const product = await tx.product.findUnique({ where: { id } });
  if (!product) throw new AppError("Product not found.", 404);
  return product;
}
async function saveSubmission(req: Request, editing = false) {
  const data = submission.parse(req.body);
  return transaction(async tx => {
    const user = await actor(tx, req);
    if (data.relatedCourseId && !await tx.course.findFirst({ where: {
      id: data.relatedCourseId, createdById: user.instructorProfile!.id, deletedAt: null, status: "PUBLISHED",
    } })) throw new AppError("Choose one of your published courses.", 400);
    if (data.relatedBookId && !await tx.book.findFirst({ where: {
      id: data.relatedBookId, ownerId: user.id, deletedAt: null, status: "APPROVED",
    } })) throw new AppError("Choose one of your approved books.", 400);
    if (editing) {
      const old = await lockProduct(tx, String(req.params.id));
      if (old.ownerId !== user.id || old.sellerProfileId) throw new AppError("You cannot edit this product.", 403);
      if (!["DRAFT", "REJECTED"].includes(old.status)) throw new AppError("Only draft or rejected submissions can be edited. Contact Aloskill for approved product changes.", 409);
      return tx.product.update({ where: { id: old.id }, data: { ...data, reviewNote: null } });
    }
    return tx.product.create({ data: { ...data, ownerId: user.id } });
  });
}
async function checkMaker(tx: Prisma.TransactionClient, makerProfileId: string | null | undefined): Promise<{ id: string; userId: string } | null> {
  if (!makerProfileId) {return null;}
  const maker = await tx.instructorProfile.findFirst({
    where: { id: makerProfileId, status: "APPROVED", deletedAt: null, user: { deletedAt: null, status: "ACTIVE" } },
    select: { id: true, userId: true },
  });
  if (!maker) {throw new AppError("Choose an approved creator as the maker, or leave it empty.", 400);}
  return maker;
}
/**
 * Admin lists a product, live at once. With a maker it is listed on their
 * behalf: the maker owns it (edits it like their own, is paid for its sales).
 * Without one, Aloskill owns and sells it.
 */
function saveAdminProduct(req: Request, editing = false): Promise<unknown> {
  const { price, makerProfileId, ...data } = adminSubmission.parse(req.body);
  return transaction(async tx => {
    const user = await actor(tx, req, true);
    const maker = await checkMaker(tx, makerProfileId);
    if (editing) {
      const old = await lockProduct(tx, String(req.params.id));
      const owner = await tx.user.findUnique({ where: { id: old.ownerId }, select: { assignedRole: { select: { role: true } } } });
      const ownerIsAdmin = Boolean(owner?.assignedRole.some(r => r.role === "ADMIN"));
      if (old.sellerProfileId) {
        throw new AppError("This product belongs to a seller. Use Review to change its price or status.", 409);
      }
      if (!ownerIsAdmin && !old.makerProfileId) {
        throw new AppError("This product was submitted by an instructor. Use Review to change its price or status.", 409);
      }
      const ownerId = maker ? maker.userId : ownerIsAdmin ? old.ownerId : user.id;
      let updated = await tx.product.update({ where: { id: old.id }, data: {
        ...data, proposedPrice: price, approvedPrice: price, makerProfileId: maker?.id ?? null, ownerId,
      } });
      // A new owner gets their own commission rate unless a custom one was set.
      if (ownerId !== old.ownerId && old.commissionSource !== "PRODUCT") {
        await tx.product.update({ where: { id: old.id }, data: { commissionRate: null } }); // else reused as a custom rate
        updated = await tx.product.update({ where: { id: old.id }, data: await finalizeCommission(tx, "product", old.id) });
      }
      await record(tx, user.id, old.id, "PRODUCT_ADMIN_UPDATED", {
        previous: { title: old.title, approvedPrice: old.approvedPrice, makerProfileId: old.makerProfileId, ownerId: old.ownerId },
        ...data, price, makerProfileId: maker?.id ?? null, ownerId,
      });
      return updated;
    }
    const created = await tx.product.create({ data: {
      ...data, ownerId: maker?.userId ?? user.id, makerProfileId: maker?.id ?? null,
      proposedPrice: price, approvedPrice: price, status: "APPROVED",
    } });
    const commission = await finalizeCommission(tx, "product", created.id);
    const product = await tx.product.update({ where: { id: created.id }, data: commission });
    await record(tx, user.id, created.id, "PRODUCT_ADMIN_CREATED", { ...data, price, makerProfileId: maker?.id ?? null, ownerId: product.ownerId, ...commission });
    return product;
  });
}
/** Tells the product's owner about a review decision (best effort: never fails the request). */
async function notifyOwner(product: { id: string; ownerId: string; sellerProfileId: string | null }, adminId: string, title: string, message: string | null): Promise<void> {
  if (product.ownerId === adminId) {
    return;
  }
  await notificationService.create({
    userId: product.ownerId, actorId: adminId, type: "APPROVAL_UPDATE", title, message,
    entityType: "PRODUCT", entityId: product.id,
    actionUrl: product.sellerProfileId ? "/dashboard/seller/products" : "/dashboard/instructor/products",
  }).catch(() => undefined);
}
const router = express.Router({ caseSensitive: true });
router.use(generalLimiter);
router.use(productCategoryRoutes);
const handle = (work: (req: Request) => Promise<unknown>) => catchAsync(async (req, res) => {
  ResponseHandler.ok(res, "Product request completed.", await work(req));
});
router.get("/public", handle(req => transaction(async tx => {
  const p = publicQuery.parse(req.query);
  const where: Prisma.ProductWhereInput = {
    AND: [
      sellableProductWhere(),
      ...(p.category ? [{ category: { equals: p.category, mode: "insensitive" as const } }] : []),
      ...(p.q ? [{ OR: [
        { title: { contains: p.q, mode: "insensitive" as const } },
        { bookAuthor: { contains: p.q, mode: "insensitive" as const } },
      ] }] : []),
    ],
  };
  const [items, total] = await Promise.all([
    tx.product.findMany({ where, select: publicSelect, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: (p.page - 1) * p.pageSize, take: p.pageSize }),
    tx.product.count({ where }),
  ]);
  return { items: items.map(publicView), total, page: p.page, pageSize: p.pageSize };
})));
router.get("/public/:id", handle(req => transaction(async tx => {
  const product = await tx.product.findFirst({ where: { AND: [{ id: String(req.params.id) }, sellableProductWhere()] }, select: publicSelect });
  if (!product) throw new AppError("Product not found.", 404);
  return publicView(product);
})));
/** Active product categories (the list sellers pick from and buyers filter by). */
router.get("/categories", handle(() => transaction(tx => tx.productCategory.findMany({
  where: { isActive: true }, orderBy: [{ position: "asc" }, { name: "asc" }], select: { id: true, name: true, slug: true },
}))));
router.get("/instructor", requireInstructor, handle(req => transaction(async tx => {
  const user = await actor(tx, req);
  const profileId = user.instructorProfile?.id ?? "";
  // Their own submissions, plus live products an admin listed with them as the maker.
  const products = await tx.product.findMany({
    where: { OR: [
      { ownerId: user.id, sellerProfileId: null },
      { makerProfileId: profileId, status: "APPROVED" },
    ] },
    orderBy: { createdAt: "desc" },
  });
  return products.map(product => ({ ...product, listedByAloskill: Boolean(profileId) && product.makerProfileId === profileId }));
})));
router.post("/instructor", requireInstructor, handle(req => saveSubmission(req)));
router.patch("/instructor/:id", requireInstructor, handle(req => saveSubmission(req, true)));
router.post("/admin", requireAdmin, handle(req => saveAdminProduct(req)));
router.patch("/admin/:id", requireAdmin, handle(req => saveAdminProduct(req, true)));
/** Approved creators an admin can name as a product's maker (makers first). */
router.get("/admin/makers", requireAdmin, handle(req => transaction(async tx => {
  await actor(tx, req, true);
  const makers = await tx.instructorProfile.findMany({
    where: { status: "APPROVED", deletedAt: null, user: { deletedAt: null } },
    select: { id: true, displayName: true, specialties: { where: { specialty: "MAKER", status: "APPROVED" }, select: { id: true } } },
    orderBy: { displayName: "asc" },
  });
  return makers
    .map(m => ({ id: m.id, displayName: m.displayName, isMaker: m.specialties.length > 0 }))
    .sort((a, b) => Number(b.isMaker) - Number(a.isMaker));
})));
router.get("/admin", requireAdmin, handle(req => transaction(async tx => {
  await actor(tx, req, true);
  const p = pagination.parse(req.query);
  const source = typeof req.query.source === "string" ? req.query.source : "all";
  const where: Prisma.ProductWhereInput = {
    ...(p.status ? { status: p.status } : {}),
    ...(source === "seller" ? { sellerProfileId: { not: null } } : source === "creator" ? { sellerProfileId: null } : {}),
    ...(req.query.changes === "1" ? { pendingChanges: { not: Prisma.DbNull } } : {}),
  };
  const [items, total] = await Promise.all([
    tx.product.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: (p.page - 1) * p.pageSize, take: p.pageSize,
      include: { owner: { select: { email: true, instructorProfile: { select: { displayName: true } }, assignedRole: { select: { role: true } } } }, makerProfile: makerSelect, sellerProfile: sellerSelect, receipts: { orderBy: { createdAt: "desc" }, take: 5 } } }),
    tx.product.count({ where }),
  ]);
  return {
    items: items.map(({ owner: { assignedRole, ...owner }, sellerProfile, ...item }) => ({
      ...item, owner,
      seller: sellerProfile ? { id: sellerProfile.id, name: shopDisplayName(sellerProfile) } : null,
      listedByAloskill: !sellerProfile && (Boolean(item.makerProfileId) || assignedRole.some(r => r.role === "ADMIN")),
    })),
    total, page: p.page, pageSize: p.pageSize,
  };
})));
router.patch("/admin/:id/review", requireAdmin, handle(async req => {
  const data = review.parse(req.body);
  const reviewed = await transaction(async tx => {
    const user = await actor(tx, req, true), old = await lockProduct(tx, String(req.params.id));
    if (data.expectedStatus && old.status !== data.expectedStatus) throw new AppError("Product is no longer pending. Refresh approvals before deciding.", 409);
    if (old.status === "DRAFT") throw new AppError("The instructor must submit this draft first.", 409);
    const commission = data.status === "APPROVED" ? await finalizeCommission(tx, "product", old.id, data.commissionRate) : {};
    const updated = await tx.product.update({ where: { id: old.id }, data: {
      status: data.status, reviewNote: data.reviewNote ?? null,
      ...(data.status === "APPROVED" ? { approvedPrice: data.approvedPrice, ...commission } : {}),
    } });
    await record(tx, user.id, old.id, "PRODUCT_REVIEWED", { previous: { status: old.status, approvedPrice: old.approvedPrice }, ...data, ...commission });
    return { updated, adminId: user.id };
  });
  await notifyOwner(reviewed.updated, reviewed.adminId,
    data.status === "APPROVED" ? `${reviewed.updated.title} is approved and on sale`
      : data.status === "REJECTED" ? `${reviewed.updated.title} was not approved`
      : `${reviewed.updated.title} was suspended`,
    data.reviewNote ?? null);
  return reviewed.updated;
}));
const changesReview = z.object({
  decision: z.enum(["APPROVE", "REJECT"]),
  approvedPrice: decimal.optional(),
  note: z.string().trim().max(1000).optional(),
}).strict().refine(v => v.decision === "APPROVE" || (v.note?.length ?? 0) >= 5, { path: ["note"], message: "Give the seller a reason of at least 5 characters." });
/**
 * Approve or reject a seller's change to a live product. Approving copies the
 * waiting fields onto the listing (price as confirmed by the admin); the
 * product stays on sale throughout.
 */
router.patch("/admin/:id/changes", requireAdmin, handle(async req => {
  const data = changesReview.parse(req.body);
  const result = await transaction(async tx => {
    const user = await actor(tx, req, true), old = await lockProduct(tx, String(req.params.id));
    if (!old.pendingChanges) {
      throw new AppError("This product has no change waiting. Refresh approvals.", 409);
    }
    const changes = readPendingChanges(old.pendingChanges);
    let updated;
    if (data.decision === "APPROVE") {
      const { proposedPrice, mrp, ...rest } = changes;
      const price = data.approvedPrice !== undefined ? data.approvedPrice.toFixed(2) : proposedPrice ?? old.approvedPrice?.toFixed(2);
      if (price !== undefined && price !== null && mrp !== undefined && mrp !== null && Number(mrp) < Number(price)) {
        throw new AppError("MRP cannot be lower than the selling price.", 400);
      }
      if (rest.category && !await tx.productCategory.findFirst({ where: { name: rest.category } })) {
        throw new AppError("The requested category no longer exists. Reject the change and ask the seller to pick another.", 409);
      }
      updated = await tx.product.update({ where: { id: old.id }, data: {
        ...rest,
        ...(mrp !== undefined ? { mrp } : {}),
        ...(proposedPrice !== undefined || data.approvedPrice !== undefined ? { proposedPrice: proposedPrice ?? price!, approvedPrice: price! } : {}),
        pendingChanges: Prisma.DbNull, pendingChangesAt: null, changesReviewNote: null,
      } });
    } else {
      updated = await tx.product.update({ where: { id: old.id }, data: {
        pendingChanges: Prisma.DbNull, pendingChangesAt: null, changesReviewNote: data.note ?? null,
      } });
    }
    await record(tx, user.id, old.id, data.decision === "APPROVE" ? "PRODUCT_CHANGES_APPROVED" : "PRODUCT_CHANGES_REJECTED", {
      changes, approvedPrice: data.approvedPrice ?? null, note: data.note ?? null,
    });
    return { updated, adminId: user.id };
  });
  await notifyOwner(result.updated, result.adminId,
    data.decision === "APPROVE" ? `Your changes to ${result.updated.title} are live` : `Your changes to ${result.updated.title} were not approved`,
    data.note ?? null);
  return result.updated;
}));
router.post("/admin/:id/receipts", requireAdmin, handle(req => {
  const data = receipt.parse(req.body);
  return transaction(async tx => {
    const user = await actor(tx, req, true), product = await lockProduct(tx, String(req.params.id));
    if (!["APPROVED", "SUSPENDED"].includes(product.status)) throw new AppError("Approve the product before receiving inventory.", 409);
    if (product.stock + data.receivedQuantity - data.damagedQuantity > 2147483647) throw new AppError("Stock limit exceeded.", 400);
    const entry = await tx.productReceipt.create({ data: { ...data, productId: product.id, receivedById: user.id } });
    await tx.product.update({ where: { id: product.id }, data: { stock: { increment: data.receivedQuantity - data.damagedQuantity } } });
    await record(tx, user.id, product.id, "PRODUCT_STOCK_RECEIVED", { receiptId: entry.id, ...data });
    return entry;
  });
}));
export const ProductRoutes = router;
