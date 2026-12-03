import { z } from 'zod';

export const BroadcastSchema = z
  .object({
    title: z.string().trim().min(3).max(150),
    message: z.string().trim().min(1).max(2000),
    audience: z.enum(['ALL', 'STUDENTS', 'INSTRUCTORS']),
    // Only links inside the site, so a broadcast cannot send users elsewhere.
    actionUrl: z
      .string()
      .trim()
      .max(300)
      .regex(/^\/(?!\/)[\w\-./?=&%#]*$/, 'Use a link inside the site that starts with /, e.g. /courses.')
      .nullable()
      .optional(),
  })
  .strict();

export const PAGE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const PageSchema = z
  .object({
    title: z.string().trim().min(2).max(150),
    body: z.string().max(100_000),
    metaDescription: z.string().trim().max(300).nullable().optional(),
    isPublished: z.boolean().default(false),
  })
  .strict();

export const ViewSchema = z
  .object({
    entityType: z.enum(['COURSE', 'BOOK', 'PROFILE']),
    entityId: z.string().uuid(),
  })
  .strict();

export const AnalyticsQuerySchema = z.object({
  days: z.coerce.number().int().refine(v => [7, 30, 90, 365].includes(v), 'Choose 7, 30, 90 or 365 days.').default(30),
});
