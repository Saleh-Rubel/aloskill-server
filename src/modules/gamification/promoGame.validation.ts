import { z } from 'zod';

const slug = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/i, 'Use letters, numbers, - or _ (up to 40).');
const money = z.coerce.number().min(1).max(1_000_000);

export const PromoQuestionSchema = z
  .object({
    id: slug,
    prompt: z.string().trim().min(5).max(200),
    options: z.array(z.string().trim().min(1).max(100)).min(2).max(4),
    answer: z.coerce.number().int().min(0).max(3),
  })
  .strict()
  .refine(q => q.answer < q.options.length, { message: 'The correct answer must be one of the options.', path: ['answer'] })
  .refine(q => new Set(q.options.map(o => o.toLowerCase())).size === q.options.length, {
    message: 'Options must be different.',
    path: ['options'],
  });

export const PromoPrizeSchema = z
  .object({
    id: slug,
    label: z.string().trim().min(3).max(60),
    discountType: z.enum(['PERCENT', 'FIXED']),
    discountValue: money,
    maxDiscount: money.nullable().default(null),
    minOrderAmount: money.nullable().default(null),
    scope: z.enum(['ALL', 'COURSES', 'BOOKS', 'PRODUCTS']),
    weight: z.coerce.number().int().min(0).max(1000),
    minCorrect: z.coerce.number().int().min(0).max(10),
  })
  .strict()
  .refine(p => p.discountType === 'FIXED' || (Number.isInteger(p.discountValue) && p.discountValue <= 100), {
    message: 'A percent prize must be a whole number from 1 to 100.',
    path: ['discountValue'],
  });

const uniqueIds = <T extends { id: string }>(items: T[]): boolean => new Set(items.map(i => i.id)).size === items.length;

export const UpdatePromoGameSchema = z
  .object({
    isEnabled: z.boolean(),
    title: z.string().trim().min(3).max(80),
    subtitle: z.string().trim().min(3).max(200),
    validHours: z.coerce.number().int().min(1).max(24 * 90),
    firstPurchaseOnly: z.boolean(),
    startsAt: z.coerce.date().nullable(),
    endsAt: z.coerce.date().nullable(),
    priority: z.coerce.number().int().min(0).max(100),
    questions: z.array(PromoQuestionSchema).min(1).max(10).refine(uniqueIds, 'Question ids must be different.'),
    prizes: z.array(PromoPrizeSchema).min(1).max(8).refine(uniqueIds, 'Prize ids must be different.'),
  })
  .partial()
  .strict();

export const PlaySchema = z
  .object({
    answers: z.record(slug, z.coerce.number().int().min(0).max(3)).refine(a => Object.keys(a).length <= 10, 'Too many answers.'),
  })
  .strict();

export const GameKindSchema = z.enum(['quiz', 'founder', 'dokan', 'mela', 'wheel']);

export const StoryPlaySchema = z
  .object({
    choices: z.record(slug, slug).refine(c => Object.keys(c).length <= 10, 'Too many choices.'),
  })
  .strict();
