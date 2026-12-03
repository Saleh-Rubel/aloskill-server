import { z } from 'zod';

export const NoteSchema = z
  .object({
    content: z.string().trim().min(1, 'Write something first.').max(5000),
    positionSeconds: z.coerce.number().int().min(0).max(86_400).nullable().optional(),
  })
  .strict();
export const NoteUpdateSchema = NoteSchema.partial().strict();

export const QuestionSchema = z
  .object({
    title: z.string().trim().min(5, 'Give your question a short title.').max(200),
    body: z.string().trim().min(1).max(5000),
  })
  .strict();
export const ReplySchema = z.object({ body: z.string().trim().min(1).max(5000) }).strict();

export const PageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z.enum(['all', 'unanswered', 'answered']).default('all'),
  mine: z.enum(['true', 'false']).optional(),
  search: z.string().trim().max(120).optional(),
});

export const RevokeSchema = z
  .object({ action: z.enum(['revoke', 'restore']), reason: z.string().trim().min(3).max(500).optional() })
  .strict()
  .refine(v => v.action === 'restore' || Boolean(v.reason), { path: ['reason'], message: 'Give a reason.' });
