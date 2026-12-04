import { z } from 'zod';
import { LEADERBOARD_PERIODS } from './gamification.logic.js';

export const LeaderboardQuerySchema = z.object({ period: z.enum(LEADERBOARD_PERIODS).default('week') });

const points = z.coerce.number().int().min(0).max(10000);
const thresholds = z
  .object({
    minRating: z.coerce.number().min(0).max(5),
    minStudents: z.coerce.number().int().min(0).max(10_000_000),
    minRevenue: z.coerce.number().min(0).max(1_000_000_000),
    minCompletion: z.coerce.number().int().min(0).max(100),
  })
  .partial()
  .strict();

export const UpdateSettingsSchema = z
  .object({
    isEnabled: z.boolean(),
    lessonPoints: points,
    coursePoints: points,
    quizPoints: points,
    reviewPoints: points,
    redeemEnabled: z.boolean(),
    pointsPerTaka: z.coerce.number().int().min(1).max(10000),
    minRedeemPoints: z.coerce.number().int().min(1).max(10_000_000),
    redeemValidDays: z.coerce.number().int().min(1).max(365),
    gold: thresholds,
    platinum: thresholds,
  })
  .partial()
  .strict();

export const AdjustPointsSchema = z
  .object({
    userId: z.string().uuid().optional(),
    email: z.string().trim().email().max(200).optional(),
    points: z.coerce
      .number()
      .int()
      .min(-100000)
      .max(100000)
      .refine(n => n !== 0, 'Points cannot be zero.'),
    note: z.string().trim().min(3).max(300),
  })
  .refine(v => Boolean(v.userId) !== Boolean(v.email), 'Give either a user id or an email.');

export const TIERS = ['NONE', 'GOLD', 'PLATINUM', 'PREMIUM'] as const;

export const SetTierSchema = z.object({ manualTier: z.enum(TIERS).nullable() }).strict();

export const TierListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(200).optional(),
  tier: z.enum(TIERS).optional(),
});

export const RedeemSchema = z.object({ amount: z.coerce.number().int().min(1).max(100000) }).strict();
