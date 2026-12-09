/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { z } from 'zod';

const price = z.coerce.number().finite().positive().max(10_000_000).multipleOf(0.01);
const ids = z.array(z.string().uuid()).max(20);

const base = z.object({
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().max(2000).nullable().optional(),
  price,
  courseIds: ids.default([]),
  bookIds: ids.default([]),
  isActive: z.boolean().default(true),
});

const itemRules = <T extends { courseIds?: string[]; bookIds?: string[] }>(v: T, ctx: z.RefinementCtx) => {
  if (v.courseIds === undefined && v.bookIds === undefined) {return;}
  const courses = v.courseIds ?? [];
  const books = v.bookIds ?? [];
  if (new Set(courses).size !== courses.length || new Set(books).size !== books.length) {
    ctx.addIssue({ code: 'custom', path: ['courseIds'], message: 'An item was added twice.' });
  }
  const count = courses.length + books.length;
  if (count < 2 || count > 20) {
    ctx.addIssue({ code: 'custom', path: ['courseIds'], message: 'A bundle needs 2 to 20 items.' });
  }
};

export const CreateBundleSchema = base.strict().superRefine(itemRules);
/** Items are replaced as a set: send both lists together, or neither. */
export const UpdateBundleSchema = base
  .partial()
  .strict()
  .superRefine((v, ctx) => {
    if ((v.courseIds === undefined) !== (v.bookIds === undefined)) {
      ctx.addIssue({ code: 'custom', path: ['courseIds'], message: 'Send courseIds and bookIds together.' });
      return;
    }
    itemRules(v, ctx);
  });

export const ListBundlesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  search: z.string().trim().max(120).optional(),
  status: z.enum(['all', 'active', 'inactive', 'disabled']).default('all'),
  /** `books` keeps only bundles made entirely of e-books (the "Books Bundle Offer" menu item). */
  kind: z.enum(['all', 'books']).default('all'),
});

export const AdminBundleStatusSchema = z
  .object({
    action: z.enum(['disable', 'enable']),
    reason: z.string().trim().min(3).max(500).optional(),
  })
  .strict()
  .refine(v => v.action === 'enable' || Boolean(v.reason), {
    path: ['reason'],
    message: 'Give the instructor a reason for turning the bundle off.',
  });
