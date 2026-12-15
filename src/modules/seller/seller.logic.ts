/* eslint-disable @typescript-eslint/explicit-function-return-type */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/**
 * Educational tools sellers: pure rules (validation, ownership keys, product
 * change requests), kept free of database and env imports so they can be unit
 * tested on their own.
 */
import { z } from 'zod';
import type { Prisma } from '../../generated/client.js';

// ─── Shared field rules ──────────────────────────────────────────────────

const noAngles = (label: string) =>
  z
    .string()
    .trim()
    .regex(/^[^<>]*$/, `${label} must not contain < or >.`);

/** Bangladeshi mobile number as 01XXXXXXXXX, or null when it is not one. */
export const normalizeBdMobile = (value: string): string | null => {
  const digits = value.replace(/[\s-]/g, '');
  const local = digits.replace(/^(\+?88)(?=01)/, '');
  return /^01[3-9]\d{8}$/.test(local) ? local : null;
};

const phone = z
  .string()
  .trim()
  .max(20)
  .transform((value, ctx) => {
    const normalized = normalizeBdMobile(value);
    if (!normalized) {
      ctx.addIssue({ code: 'custom', message: 'Enter an 11-digit Bangladeshi mobile number, like 01712345678.' });
      return z.NEVER;
    }
    return normalized;
  });

const optionalText = (label: string, max: number) =>
  noAngles(label)
    .max(max, `${label} must be at most ${max} characters.`)
    .nullable()
    .optional()
    .transform(value => (value === '' || value === undefined ? null : value));

const httpUrl = z
  .string()
  .trim()
  .max(2048)
  .url()
  .refine(url => /^https?:\/\//i.test(url), 'Use an http(s) image URL.');

export const password = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128)
  .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
  .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
  .regex(/[0-9]/, 'Password must contain at least one number');

const shopFields = {
  contactName: noAngles('Name')
    .min(3, 'Name must be at least 3 characters.')
    .max(100, 'Name must be at most 100 characters.'),
  phoneNumber: phone,
  shopName: optionalText('Shop or company name', 120),
  address: noAngles('Address').min(5, 'Enter your full address.').max(255),
  district: noAngles('District').min(2, 'Choose your district.').max(40),
};

/** "Join as an educational tools seller". Password is optional only for a signed-in user. */
export const SellerSignupSchema = z.object({
  body: z
    .object({
      ...shopFields,
      email: z.email('Enter a valid email address.').max(254),
      password: password.optional().nullable(),
    })
    .strict(),
});
export type SellerSignup = z.infer<typeof SellerSignupSchema>['body'];

export const UpdateShopSchema = z
  .object({
    ...shopFields,
    logoUrl: httpUrl.nullable().optional(),
  })
  .partial()
  .strict();

export const AdminSellerActionSchema = z
  .object({
    action: z.enum(['APPROVE', 'REJECT', 'SUSPEND', 'UNSUSPEND']),
    note: z.string().trim().max(1000).optional(),
  })
  .strict()
  .refine(v => !['REJECT', 'SUSPEND'].includes(v.action) || (v.note?.length ?? 0) >= 5, {
    path: ['note'],
    message: 'Give the seller a reason of at least 5 characters.',
  });

export const SellerCommissionSchema = z
  .object({
    productCommissionRate: z.number().finite().min(0).max(100).multipleOf(0.01).nullable(),
  })
  .strict();

// ─── Seller products ─────────────────────────────────────────────────────

const money = z.number().finite().positive().max(10_000_000).multipleOf(0.01);

export const SellerProductSchema = z
  .object({
    title: noAngles('Title').min(2).max(200),
    description: z.string().trim().min(10).max(20000),
    category: z.string().trim().min(2).max(80),
    imageUrls: z.array(httpUrl).min(1, 'Add at least one photo.').max(6, 'Add at most 6 photos.'),
    price: money,
    mrp: money.nullable().optional(),
    weight: z.number().int().min(1).max(100000), // grams
    bookAuthor: optionalText('Author', 200),
    bookPublisher: optionalText('Publisher', 200),
    isbn: z
      .string()
      .trim()
      .max(20)
      .regex(/^[0-9Xx-]*$/, 'ISBN can only have numbers, dashes and X.')
      .nullable()
      .optional()
      .transform(value => (value === '' || value === undefined ? null : value)),
    status: z.enum(['DRAFT', 'PENDING']),
  })
  .strict()
  .refine(v => v.mrp === null || v.mrp === undefined || v.mrp >= v.price, {
    path: ['mrp'],
    message: 'MRP must be the same as or higher than the selling price.',
  });
export type SellerProductInput = z.infer<typeof SellerProductSchema>;

/** Fields a seller may change on an approved product; the change waits for review. */
export const CHANGE_FIELDS = [
  'title',
  'description',
  'category',
  'imageUrls',
  'proposedPrice',
  'mrp',
  'weight',
  'bookAuthor',
  'bookPublisher',
  'isbn',
] as const;
export type ChangeField = (typeof CHANGE_FIELDS)[number];
export type ProductDetails = {
  title: string;
  description: string;
  category: string;
  imageUrls: string[];
  proposedPrice: string;
  mrp: string | null;
  weight: number;
  bookAuthor: string | null;
  bookPublisher: string | null;
  isbn: string | null;
};

const cents = (value: number | string) => Math.round(Number(value) * 100);

/** Product columns from a seller's form (prices as 2-decimal strings). */
export const detailsFromInput = (input: SellerProductInput): ProductDetails => ({
  title: input.title,
  description: input.description,
  category: input.category,
  imageUrls: input.imageUrls,
  proposedPrice: (cents(input.price) / 100).toFixed(2),
  mrp: input.mrp === null || input.mrp === undefined ? null : (cents(input.mrp) / 100).toFixed(2),
  weight: input.weight,
  bookAuthor: input.bookAuthor ?? null,
  bookPublisher: input.bookPublisher ?? null,
  isbn: input.isbn ?? null,
});

const same = (a: unknown, b: unknown, field: ChangeField) => {
  if (field === 'imageUrls') {
    return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
  }
  if (field === 'proposedPrice' || field === 'mrp') {
    // Strings, numbers or Prisma Decimals (which print as plain numbers).
    const amount = (v: unknown) =>
      v === null || v === undefined ? null : cents((v as { toString: () => string }).toString());
    return amount(a) === amount(b);
  }
  return (a ?? null) === (b ?? null);
};

/**
 * Only the fields that differ from the live listing. The price is compared
 * with the approved (live) price, so re-sending the same form changes nothing.
 */
export const changedFields = (
  live: Omit<ProductDetails, 'proposedPrice' | 'mrp'> & { approvedPrice: unknown; mrp: unknown },
  next: ProductDetails
): Partial<ProductDetails> => {
  const current: Record<ChangeField, unknown> = {
    ...live,
    proposedPrice: live.approvedPrice,
    mrp: live.mrp,
  } as Record<ChangeField, unknown>;
  const out: Partial<ProductDetails> = {};
  for (const field of CHANGE_FIELDS) {
    if (!same(current[field], next[field], field)) {
      (out as Record<string, unknown>)[field] = next[field];
    }
  }
  return out;
};

/** Reads a stored change request back, keeping only known fields. */
export const readPendingChanges = (value: unknown): Partial<ProductDetails> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const out: Partial<ProductDetails> = {};
  for (const field of CHANGE_FIELDS) {
    if (field in (value as Record<string, unknown>)) {
      (out as Record<string, unknown>)[field] = (value as Record<string, unknown>)[field];
    }
  }
  return out;
};

// ─── Ownership ───────────────────────────────────────────────────────────

/**
 * Who funds a coupon and owns a checkout line. Instructor and seller ids come
 * from different tables, so they are prefixed to never collide.
 */
export const ownerKey = (kind: 'instructor' | 'seller', id: string | null | undefined) =>
  id ? `${kind}:${id}` : null;

/** Line owner for a product: the seller when a seller listed it, else the owner's creator profile. */
export const productOwnerKey = (product: {
  sellerProfileId: string | null;
  owner?: { instructorProfile?: { id: string } | null } | null;
}) =>
  product.sellerProfileId
    ? ownerKey('seller', product.sellerProfileId)
    : ownerKey('instructor', product.owner?.instructorProfile?.id);

/** Coupon funder key: instructor coupon, seller coupon, or null for a platform coupon. */
export const couponOwnerKey = (coupon: { instructorId: string | null; sellerId?: string | null }) =>
  coupon.instructorId ? ownerKey('instructor', coupon.instructorId) : ownerKey('seller', coupon.sellerId);

/** A shop can sell when it is approved and not suspended. */
export const shopCanSell = (profile: { status: string; suspendedAt: Date | null } | null | undefined) =>
  profile?.status === 'APPROVED' && !profile.suspendedAt;

/**
 * Products buyers may see and buy: approved, priced, owned by an active
 * account, and either listed by a live seller, or by an approved instructor or
 * an admin (Aloskill's own products).
 */
export const sellableProductWhere = (): Prisma.ProductWhereInput => ({
  status: 'APPROVED',
  approvedPrice: { not: null },
  owner: { deletedAt: null, status: 'ACTIVE' },
  OR: [
    { sellerProfileId: { not: null }, sellerProfile: { status: 'APPROVED', suspendedAt: null } },
    {
      sellerProfileId: null,
      owner: {
        OR: [
          { instructorProfile: { status: 'APPROVED', deletedAt: null } },
          { assignedRole: { some: { role: 'ADMIN' } } },
        ],
      },
    },
  ],
});

// ─── Shop slug ───────────────────────────────────────────────────────────

export const shopSlugBase = (name: string, seed: string) => {
  const base = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base.length >= 3 ? base : `shop-${seed.replace(/[^a-z0-9]/gi, '').slice(0, 8).toLowerCase()}`;
};

/** Name buyers see for a shop. */
export const shopDisplayName = (profile: { shopName: string | null; contactName: string }) =>
  // An empty shop name falls back to the person's name.
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
  profile.shopName?.trim() || profile.contactName;
