/* eslint-disable require-await */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * Points, achievements, leaderboards and instructor tiers.
 *
 * Points are derived from what already happened (finished lessons, completed
 * courses, passed quizzes, reviews), keyed by (user, reason, source), so a
 * sync can run any number of times without double-counting and also
 * backfills history. Entries take the date of the activity, so a backfill
 * never floods "this week".
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { type Request } from 'express';
import { executeDbOperation } from '../../config/database.js';
import { type InstructorTier, type Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import { couponUsage } from '../coupon/coupon.service.js';
import { currentUser, personSelect } from '../learning/learning.access.js';
import {
  ACHIEVEMENTS,
  computeTier,
  dhakaDay,
  earnedAchievementCodes,
  type InstructorMetrics,
  type LeaderboardPeriod,
  periodStart,
  redemptionCost,
  rewardCode,
  SPEND_REASONS,
  streaks,
} from './gamification.logic.js';
import {
  AdjustPointsSchema,
  LeaderboardQuerySchema,
  RedeemSchema,
  SetTierSchema,
  TierListQuerySchema,
  UpdateSettingsSchema,
} from './gamification.validation.js';

type Db = Prisma.TransactionClient;
type Actor = { user?: { id?: string; email?: string } };

// ── Settings ─────────────────────────────────────────────────────────────

// The settings row is created on first read. Many requests can do that first
// read at once on a fresh database, and an upsert there races into a unique
// constraint error (P2002). INSERT ... ON CONFLICT DO NOTHING (createMany with
// skipDuplicates) never fails on a duplicate, so it is safe in parallel and
// inside a transaction, then the row is read back.
async function readSettings(db: Db) {
  await db.gamificationSettings.createMany({ data: [{ id: 'default' }], skipDuplicates: true });
  return db.gamificationSettings.findUniqueOrThrow({ where: { id: 'default' } });
}

const toNumber = (v: Prisma.Decimal | number) => Number(v);

const publicSettings = (s: Awaited<ReturnType<typeof readSettings>>) => ({
  isEnabled: s.isEnabled,
  lessonPoints: s.lessonPoints,
  coursePoints: s.coursePoints,
  quizPoints: s.quizPoints,
  reviewPoints: s.reviewPoints,
  redeemEnabled: s.redeemEnabled,
  pointsPerTaka: s.pointsPerTaka,
  minRedeemPoints: s.minRedeemPoints,
  redeemValidDays: s.redeemValidDays,
  gold: {
    minRating: toNumber(s.goldMinRating),
    minStudents: s.goldMinStudents,
    minRevenue: toNumber(s.goldMinRevenue),
    minCompletion: s.goldMinCompletion,
  },
  platinum: {
    minRating: toNumber(s.platinumMinRating),
    minStudents: s.platinumMinStudents,
    minRevenue: toNumber(s.platinumMinRevenue),
    minCompletion: s.platinumMinCompletion,
  },
  updatedAt: s.updatedAt,
});

// ── Learner sync ─────────────────────────────────────────────────────────

/** Brings one learner's points and achievements up to date. Safe to repeat. */
export async function syncLearner(db: Db, userId: string) {
  const settings = await readSettings(db);
  if (!settings.isEnabled) {return;}

  const [lessons, courses, quizzes, reviews] = await Promise.all([
    db.lessonProgress.findMany({ where: { userId, completed: true }, select: { lessonId: true, completedAt: true, updatedAt: true } }),
    db.enrollment.findMany({ where: { userId, status: 'COMPLETED' }, select: { courseId: true, completedAt: true, updatedAt: true } }),
    db.quizResult.findMany({
      where: { userId, isPassed: true, submittedAt: { not: null } },
      select: { quizId: true, scoreAchieved: true, submittedAt: true },
      orderBy: { submittedAt: 'asc' },
    }),
    db.review.findMany({ where: { userId, deletedAt: null }, select: { id: true, createdAt: true } }),
  ]);

  const firstPass = new Map<string, Date>();
  for (const q of quizzes) {if (!firstPass.has(q.quizId)) {firstPass.set(q.quizId, q.submittedAt ?? new Date());}}

  const rows: Prisma.PointsEntryCreateManyInput[] = [
    ...lessons.map(l => ({ userId, reason: 'LESSON_COMPLETED', sourceId: l.lessonId, points: settings.lessonPoints, createdAt: l.completedAt ?? l.updatedAt })),
    ...courses.map(c => ({ userId, reason: 'COURSE_COMPLETED', sourceId: c.courseId, points: settings.coursePoints, createdAt: c.completedAt ?? c.updatedAt })),
    ...[...firstPass].map(([quizId, at]) => ({ userId, reason: 'QUIZ_PASSED', sourceId: quizId, points: settings.quizPoints, createdAt: at })),
    ...reviews.map(r => ({ userId, reason: 'REVIEW_POSTED', sourceId: r.id, points: settings.reviewPoints, createdAt: r.createdAt })),
  ].filter(r => r.points > 0);
  if (rows.length) {await db.pointsEntry.createMany({ data: rows, skipDuplicates: true });}

  const activeDays = lessons.map(l => dhakaDay(l.completedAt ?? l.updatedAt));
  const { best } = streaks(activeDays, dhakaDay(new Date()));
  const codes = earnedAchievementCodes({
    lessons: lessons.length,
    courses: courses.length,
    reviews: reviews.length,
    perfectQuiz: quizzes.some(q => Number(q.scoreAchieved) >= 100),
    bestStreak: best,
  });
  if (codes.length) {
    await db.userAchievement.createMany({ data: codes.map(code => ({ userId, code })), skipDuplicates: true });
  }
}

const pending = new Map<string, NodeJS.Timeout>();

/**
 * Called after a lesson, quiz or review is saved. Runs a moment later, off the
 * request, and merges bursts (a student finishing several lessons quickly).
 * A failure is logged and never affects the action that triggered it.
 */
export function queueLearnerSync(userId: string | undefined | null) {
  if (!userId) {return;}
  const existing = pending.get(userId);
  if (existing) {clearTimeout(existing);}
  pending.set(
    userId,
    setTimeout(() => {
      pending.delete(userId);
      executeDbOperation(prisma => syncLearner(prisma, userId)).catch(error =>
        console.error('Gamification sync failed', error)
      );
    }, 1500).unref()
  );
}

/** Same as queueLearnerSync when only the email is at hand. */
export function queueLearnerSyncByEmail(email: string | undefined | null) {
  if (!email) {return;}
  executeDbOperation(prisma => prisma.user.findUnique({ where: { email }, select: { id: true } }))
    .then(user => queueLearnerSync(user?.id))
    .catch(error => console.error('Gamification sync failed', error));
}

// ── Learner endpoints ────────────────────────────────────────────────────

/** Points earned (spending excluded), or with `balance` the points left to spend. */
async function sumPoints(db: Db, userId: string, since: Date | null, balance = false) {
  const agg = await db.pointsEntry.aggregate({
    where: {
      userId,
      ...(since ? { createdAt: { gte: since } } : {}),
      ...(balance ? {} : { reason: { notIn: SPEND_REASONS } }),
    },
    _sum: { points: true },
  });
  return agg._sum.points ?? 0;
}

async function rankOf(db: Db, userId: string, since: Date | null) {
  const mine = await sumPoints(db, userId, since);
  if (mine <= 0) {return { points: mine, rank: null };}
  const rows = since
    ? await db.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*)::bigint AS n FROM (
          SELECT "userId" FROM points_entries
          WHERE "createdAt" >= ${since} AND reason NOT IN ('REDEEMED', 'REDEEM_REFUNDED')
          GROUP BY "userId" HAVING SUM(points) > ${mine}
        ) t`
    : await db.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*)::bigint AS n FROM (
          SELECT "userId" FROM points_entries WHERE reason NOT IN ('REDEEMED', 'REDEEM_REFUNDED')
          GROUP BY "userId" HAVING SUM(points) > ${mine}
        ) t`;
  return { points: mine, rank: Number(rows[0]?.n ?? 0) + 1 };
}

async function me(req: Request) {
  return executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req as Actor);
    await syncLearner(prisma, user.id);
    const settings = await readSettings(prisma);
    const now = new Date();
    const [balance, rewards, total, week, earned, recent, lessonDays] = await Promise.all([
      sumPoints(prisma, user.id, null, true),
      rewardCoupons(prisma, user.id),
      rankOf(prisma, user.id, null),
      rankOf(prisma, user.id, periodStart('week', now)),
      prisma.userAchievement.findMany({ where: { userId: user.id }, select: { code: true, earnedAt: true } }),
      prisma.pointsEntry.findMany({
        where: { userId: user.id },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: { id: true, points: true, reason: true, note: true, createdAt: true },
      }),
      prisma.lessonProgress.findMany({
        where: { userId: user.id, completed: true },
        select: { completedAt: true, updatedAt: true },
      }),
    ]);
    const earnedAt = new Map(earned.map(e => [e.code, e.earnedAt]));
    const streak = streaks(lessonDays.map(l => dhakaDay(l.completedAt ?? l.updatedAt)), dhakaDay(now));
    return {
      enabled: settings.isEnabled,
      pointsPerAction: {
        lesson: settings.lessonPoints,
        course: settings.coursePoints,
        quiz: settings.quizPoints,
        review: settings.reviewPoints,
      },
      totalPoints: total.points,
      balance,
      redeem: {
        enabled: settings.redeemEnabled,
        pointsPerTaka: settings.pointsPerTaka,
        minPoints: settings.minRedeemPoints,
        validDays: settings.redeemValidDays,
      },
      rewards,
      allTimeRank: total.rank,
      weekPoints: week.points,
      weekRank: week.rank,
      streak,
      achievements: ACHIEVEMENTS.map(a => ({
        code: a.code,
        title: a.title,
        description: a.description,
        earnedAt: earnedAt.get(a.code) ?? null,
      })),
      recent,
    };
  });
}

// ── Points for coupons ───────────────────────────────────────────────────

/** A student's reward coupons, newest first, with whether each is still usable. */
async function rewardCoupons(db: Db, userId: string) {
  const coupons = await db.coupon.findMany({
    where: { ownerUserId: userId, promoPlay: { is: null } },
    orderBy: { createdAt: 'desc' },
    take: 50,
    select: {
      id: true,
      code: true,
      discountValue: true,
      endsAt: true,
      createdAt: true,
      deletedAt: true,
      redemptions: { where: { order: { status: { notIn: ['FAILED', 'CANCELLED'] } } }, select: { orderId: true } },
    },
  });
  const spent = await db.pointsEntry.findMany({
    where: { userId, reason: 'REDEEMED', sourceId: { in: coupons.map(c => c.id) } },
    select: { sourceId: true, points: true },
  });
  const cost = new Map(spent.map(e => [e.sourceId, -e.points]));
  const now = new Date();
  return coupons.map(c => ({
    id: c.id,
    code: c.code,
    amount: Number(c.discountValue),
    points: cost.get(c.id) ?? 0,
    createdAt: c.createdAt,
    endsAt: c.endsAt,
    status: c.deletedAt
      ? ('cancelled' as const)
      : c.redemptions.length
        ? ('used' as const)
        : c.endsAt && c.endsAt <= now
          ? ('expired' as const)
          : ('active' as const),
  }));
}

/** One student's points changes run one at a time, so a balance can't be spent twice. */
const lockUser = (tx: Db, userId: string) =>
  tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`points:${userId}`}, 0))::text`;

async function redeem(req: Request) {
  const { amount } = RedeemSchema.parse(req.body ?? {});
  return executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      const user = await currentUser(tx, req as Actor);
      await lockUser(tx, user.id);
      const settings = await readSettings(tx);
      const balance = await sumPoints(tx, user.id, null, true);
      const check = redemptionCost(amount, balance, {
        enabled: settings.isEnabled && settings.redeemEnabled,
        pointsPerTaka: settings.pointsPerTaka,
        minPoints: settings.minRedeemPoints,
      });
      if (!check.ok) {throw new AppError(check.message, 400);}

      let code = rewardCode(randomBytes(8));
      for (let i = 0; i < 5 && (await tx.coupon.findUnique({ where: { code }, select: { id: true } })); i++) {
        code = rewardCode(randomBytes(8));
      }
      const endsAt = new Date(Date.now() + settings.redeemValidDays * 86_400_000);
      const coupon = await tx.coupon.create({
        data: {
          code,
          description: `Reward for ${check.cost} points`,
          discountType: 'FIXED',
          discountValue: amount,
          scope: 'ALL',
          endsAt,
          usageLimit: 1,
          perUserLimit: 1,
          ownerUserId: user.id,
          createdById: user.id,
        },
      });
      await tx.pointsEntry.create({
        data: { userId: user.id, points: -check.cost, reason: 'REDEEMED', sourceId: coupon.id, note: `Coupon ${code}` },
      });
      return { id: coupon.id, code, amount, points: check.cost, endsAt, balance: balance - check.cost };
    })
  );
}

/** Gives the points back for a reward coupon that was never used. */
async function cancelReward(req: Request) {
  const couponId = String(req.params.couponId);
  return executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      const user = await currentUser(tx, req as Actor);
      await lockUser(tx, user.id);
      await tx.$queryRaw`SELECT id FROM coupons WHERE id = ${couponId} FOR UPDATE`;
      const coupon = await tx.coupon.findFirst({
        where: { id: couponId, ownerUserId: user.id, promoPlay: { is: null }, deletedAt: null },
        select: { id: true, code: true },
      });
      if (!coupon) {throw new AppError('Reward coupon not found.', 404);}
      const usage = await couponUsage(tx, coupon.id, user.id);
      if (usage.total > 0) {
        throw new AppError('This coupon is on an order. It can be returned only if that order fails or is cancelled.', 409);
      }
      const spent = await tx.pointsEntry.findUnique({
        where: { userId_reason_sourceId: { userId: user.id, reason: 'REDEEMED', sourceId: coupon.id } },
        select: { points: true },
      });
      await tx.coupon.update({ where: { id: coupon.id }, data: { isActive: false, deletedAt: new Date() } });
      if (spent) {
        await tx.pointsEntry.create({
          data: { userId: user.id, points: -spent.points, reason: 'REDEEM_REFUNDED', sourceId: coupon.id, note: `Coupon ${coupon.code} returned` },
        });
      }
      return { id: coupon.id, refunded: spent ? -spent.points : 0, balance: await sumPoints(tx, user.id, null, true) };
    })
  );
}

async function topLearners(db: Db, period: LeaderboardPeriod, take: number) {
  const since = periodStart(period, new Date());
  const groups = await db.pointsEntry.groupBy({
    by: ['userId'],
    where: { reason: { notIn: SPEND_REASONS }, ...(since ? { createdAt: { gte: since } } : {}) },
    _sum: { points: true },
    orderBy: { _sum: { points: 'desc' } },
    take,
  });
  const users = await db.user.findMany({
    where: { id: { in: groups.map(g => g.userId) } },
    select: personSelect,
  });
  const byId = new Map(users.map(u => [u.id, u]));
  return groups
    .filter(g => (g._sum.points ?? 0) > 0)
    .map((g, i) => {
      const u = byId.get(g.userId);
      return {
        rank: i + 1,
        userId: g.userId,
        // Names and avatars only; never emails on a public list.
        name: u?.studentProfile?.displayName ?? u?.instructorProfile?.displayName ?? 'Learner',
        avatarUrl: u?.avatarUrl ?? null,
        points: g._sum.points ?? 0,
      };
    });
}

async function leaderboard(req: Request) {
  const { period } = LeaderboardQuerySchema.parse(req.query);
  return executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req as Actor);
    const [entries, mine] = await Promise.all([
      topLearners(prisma, period, 20),
      rankOf(prisma, user.id, periodStart(period, new Date())),
    ]);
    return { period, entries, me: { userId: user.id, ...mine } };
  });
}

// ── Instructor tiers ─────────────────────────────────────────────────────

async function instructorMetrics(db: Db, instructor: { id: string; userId: string }): Promise<InstructorMetrics> {
  const courseWhere: Prisma.CourseWhereInput = {
    deletedAt: null,
    OR: [{ createdById: instructor.id }, { courseInstructors: { some: { instructorId: instructor.id } } }],
  };
  const [ratings, students, completed, revenue] = await Promise.all([
    db.review.aggregate({
      where: { deletedAt: null, course: courseWhere },
      _avg: { rating: true },
      _count: { _all: true },
    }),
    db.enrollment.findMany({
      where: { course: courseWhere, status: { in: ['ACTIVE', 'COMPLETED'] } },
      distinct: ['userId'],
      select: { userId: true },
    }),
    db.enrollment.groupBy({
      by: ['status'],
      where: { course: courseWhere, status: { in: ['ACTIVE', 'COMPLETED'] } },
      _count: { _all: true },
    }),
    db.financialEntry.aggregate({ where: { instructorId: instructor.userId }, _sum: { netSaleAmount: true } }),
  ]);
  const done = completed.find(c => c.status === 'COMPLETED')?._count._all ?? 0;
  const all = completed.reduce((n, c) => n + c._count._all, 0);
  return {
    rating: ratings._count._all ? Math.round((ratings._avg.rating ?? 0) * 100) / 100 : null,
    reviewCount: ratings._count._all,
    students: students.length,
    revenue: Number(revenue._sum.netSaleAmount ?? 0),
    completionRate: all ? Math.round((done / all) * 1000) / 10 : null,
  };
}

/** Recomputes every instructor's tier from the current thresholds. */
export async function recomputeInstructorTiers(db: Db) {
  const s = publicSettings(await readSettings(db));
  const instructors = await db.instructorProfile.findMany({ select: { id: true, userId: true } });
  let changed = 0;
  for (const instructor of instructors) {
    const metrics = await instructorMetrics(db, instructor);
    const tier = computeTier(metrics, s.gold, s.platinum);
    const before = await db.instructorBadge.findUnique({ where: { instructorId: instructor.id }, select: { computedTier: true } });
    await db.instructorBadge.upsert({
      where: { instructorId: instructor.id },
      create: { instructorId: instructor.id, computedTier: tier, metrics, computedAt: new Date() },
      update: { computedTier: tier, metrics, computedAt: new Date() },
    });
    if ((before?.computedTier ?? 'NONE') !== tier) {changed++;}
  }
  return { instructors: instructors.length, changed };
}

const effectiveTier = (b: { computedTier: InstructorTier; manualTier: InstructorTier | null } | null) =>
  b ? b.manualTier ?? b.computedTier : 'NONE';

async function publicInstructorTier(req: Request) {
  // Accepts the instructor profile id or the instructor's user id (public profile URLs use the user id).
  const id = String(req.params.instructorId);
  if (!/^[0-9a-f-]{36}$/i.test(id)) {throw new AppError('Instructor not found.', 404);}
  return executeDbOperation(async prisma => {
    const profile = await prisma.instructorProfile.findFirst({
      where: { OR: [{ id }, { userId: id }], deletedAt: null },
      select: { id: true, badge: { select: { computedTier: true, manualTier: true } } },
    });
    if (!profile) {throw new AppError('Instructor not found.', 404);}
    return { instructorId: profile.id, tier: effectiveTier(profile.badge) };
  });
}

// ── Admin ────────────────────────────────────────────────────────────────

async function adminActor(db: Db, req: Request) {
  const user = await currentUser(db, req as Actor);
  if (!user.assignedRole.some(r => r.role === 'ADMIN')) {throw new AppError('Admin access required.', 403);}
  return user;
}

async function adminSettings() {
  return executeDbOperation(async prisma => publicSettings(await readSettings(prisma)));
}

async function adminUpdateSettings(req: Request) {
  const body = UpdateSettingsSchema.parse(req.body);
  return executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      const admin = await adminActor(tx, req);
      const before = publicSettings(await readSettings(tx));
      const next = {
        ...before,
        ...body,
        gold: { ...before.gold, ...body.gold },
        platinum: { ...before.platinum, ...body.platinum },
      };
      const t = (k: keyof typeof next.gold) => next.platinum[k] >= next.gold[k];
      if (!(t('minRating') && t('minStudents') && t('minRevenue') && t('minCompletion'))) {
        throw new AppError('Platinum thresholds must be at least as high as Gold thresholds.', 400);
      }
      const row = await tx.gamificationSettings.update({
        where: { id: 'default' },
        data: {
          isEnabled: next.isEnabled,
          lessonPoints: next.lessonPoints,
          coursePoints: next.coursePoints,
          quizPoints: next.quizPoints,
          reviewPoints: next.reviewPoints,
          redeemEnabled: next.redeemEnabled,
          pointsPerTaka: next.pointsPerTaka,
          minRedeemPoints: next.minRedeemPoints,
          redeemValidDays: next.redeemValidDays,
          goldMinRating: next.gold.minRating,
          goldMinStudents: next.gold.minStudents,
          goldMinRevenue: next.gold.minRevenue,
          goldMinCompletion: next.gold.minCompletion,
          platinumMinRating: next.platinum.minRating,
          platinumMinStudents: next.platinum.minStudents,
          platinumMinRevenue: next.platinum.minRevenue,
          platinumMinCompletion: next.platinum.minCompletion,
          updatedById: admin.id,
        },
      });
      const after = publicSettings(row);
      await tx.auditLog.create({
        data: {
          userId: admin.id,
          action: 'GAMIFICATION_SETTINGS_UPDATED',
          entityType: 'GAMIFICATION_SETTINGS',
          entityId: 'default',
          changesBefore: before as unknown as Prisma.InputJsonValue,
          changesAfter: after as unknown as Prisma.InputJsonValue,
        },
      });
      return after;
    })
  );
}

async function adminOverview() {
  return executeDbOperation(async prisma => {
    const since30 = periodStart('month', new Date());
    const [settings, total, last30, earners30, achievementCounts, badges, top, spent, rewardsIssued, rewardsUsed] = await Promise.all([
      readSettings(prisma),
      prisma.pointsEntry.aggregate({ where: { reason: { notIn: SPEND_REASONS } }, _sum: { points: true } }),
      prisma.pointsEntry.aggregate({
        where: { reason: { notIn: SPEND_REASONS }, createdAt: { gte: since30 ?? undefined } },
        _sum: { points: true },
      }),
      prisma.pointsEntry.groupBy({ by: ['userId'], where: { createdAt: { gte: since30 ?? undefined } } }),
      prisma.userAchievement.groupBy({ by: ['code'], _count: { _all: true } }),
      prisma.instructorBadge.findMany({ select: { computedTier: true, manualTier: true } }),
      topLearners(prisma, 'all', 10),
      prisma.pointsEntry.aggregate({ where: { reason: { in: SPEND_REASONS } }, _sum: { points: true } }),
      prisma.coupon.count({ where: { ownerUserId: { not: null }, promoPlay: { is: null }, deletedAt: null } }),
      prisma.couponRedemption.aggregate({
        where: { coupon: { ownerUserId: { not: null }, promoPlay: { is: null } }, order: { status: { notIn: ['FAILED', 'CANCELLED'] } } },
        _count: { _all: true },
        _sum: { discountAmount: true },
      }),
    ]);
    const counts = new Map(achievementCounts.map(a => [a.code, a._count._all]));
    const tiers = { NONE: 0, GOLD: 0, PLATINUM: 0, PREMIUM: 0 } as Record<InstructorTier, number>;
    for (const b of badges) {tiers[effectiveTier(b)]++;}
    return {
      enabled: settings.isEnabled,
      totalPoints: total._sum.points ?? 0,
      pointsLast30Days: last30._sum.points ?? 0,
      activeEarnersLast30Days: earners30.length,
      redemptions: {
        pointsSpent: -(spent._sum.points ?? 0),
        couponsIssued: rewardsIssued,
        couponsUsed: rewardsUsed._count._all,
        discountGiven: Number(rewardsUsed._sum.discountAmount ?? 0),
      },
      achievements: ACHIEVEMENTS.map(a => ({ code: a.code, title: a.title, description: a.description, earnedBy: counts.get(a.code) ?? 0 })),
      tiers,
      topLearners: top,
    };
  });
}

async function adminAdjustPoints(req: Request) {
  const body = AdjustPointsSchema.parse(req.body);
  return executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      const admin = await adminActor(tx, req);
      const target = await tx.user.findFirst({
        where: { deletedAt: null, ...(body.userId ? { id: body.userId } : { email: body.email?.toLowerCase() }) },
        select: { id: true },
      });
      if (!target) {throw new AppError('User not found.', 404);}
      const entry = await tx.pointsEntry.create({
        data: { userId: target.id, points: body.points, reason: 'ADJUSTMENT', sourceId: randomUUID(), note: body.note },
      });
      await tx.auditLog.create({
        data: {
          userId: admin.id,
          action: 'GAMIFICATION_POINTS_ADJUSTED',
          entityType: 'USER',
          entityId: target.id,
          changesAfter: { points: body.points, note: body.note, entryId: entry.id },
        },
      });
      return { entryId: entry.id, userId: target.id, points: body.points, total: await sumPoints(tx, target.id, null, true) };
    })
  );
}

async function adminTiers(req: Request) {
  const q = TierListQuerySchema.parse(req.query);
  return executeDbOperation(async prisma => {
    const where: Prisma.InstructorProfileWhereInput = {
      ...(q.search
        ? {
            OR: [
              { displayName: { contains: q.search, mode: 'insensitive' } },
              { user: { email: { contains: q.search, mode: 'insensitive' } } },
            ],
          }
        : {}),
      ...(q.tier
        ? q.tier === 'NONE'
          ? {
              OR: [
                { badge: null },
                { badge: { manualTier: 'NONE' } },
                { badge: { manualTier: null, computedTier: 'NONE' } },
              ],
            }
          : { OR: [{ badge: { manualTier: q.tier } }, { badge: { manualTier: null, computedTier: q.tier } }] }
        : {}),
    };
    const [total, rows] = await Promise.all([
      prisma.instructorProfile.count({ where }),
      prisma.instructorProfile.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        select: {
          id: true,
          displayName: true,
          user: { select: { email: true, avatarUrl: true } },
          badge: true,
        },
      }),
    ]);
    return {
      total,
      page: q.page,
      limit: q.limit,
      instructors: rows.map(r => ({
        instructorId: r.id,
        name: r.displayName ?? r.user.email,
        email: r.user.email,
        avatarUrl: r.user.avatarUrl,
        tier: effectiveTier(r.badge),
        computedTier: r.badge?.computedTier ?? 'NONE',
        manualTier: r.badge?.manualTier ?? null,
        metrics: (r.badge?.metrics as InstructorMetrics | null) ?? null,
        computedAt: r.badge?.computedAt ?? null,
      })),
    };
  });
}

async function adminSetTier(req: Request) {
  const instructorId = String(req.params.instructorId);
  const { manualTier } = SetTierSchema.parse(req.body);
  return executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      const admin = await adminActor(tx, req);
      const instructor = await tx.instructorProfile.findUnique({ where: { id: instructorId }, select: { id: true } });
      if (!instructor) {throw new AppError('Instructor not found.', 404);}
      const before = await tx.instructorBadge.findUnique({ where: { instructorId } });
      const badge = await tx.instructorBadge.upsert({
        where: { instructorId },
        create: { instructorId, manualTier, updatedById: admin.id },
        update: { manualTier, updatedById: admin.id },
      });
      await tx.auditLog.create({
        data: {
          userId: admin.id,
          action: 'INSTRUCTOR_TIER_SET',
          entityType: 'INSTRUCTOR',
          entityId: instructorId,
          changesBefore: { manualTier: before?.manualTier ?? null },
          changesAfter: { manualTier },
        },
      });
      return { instructorId, tier: effectiveTier(badge), computedTier: badge.computedTier, manualTier: badge.manualTier };
    })
  );
}

async function adminRecompute(req: Request) {
  return executeDbOperation(async prisma => {
    const admin = await adminActor(prisma, req);
    const result = await recomputeInstructorTiers(prisma);
    await prisma.auditLog.create({
      data: {
        userId: admin.id,
        action: 'INSTRUCTOR_TIERS_RECOMPUTED',
        entityType: 'GAMIFICATION_SETTINGS',
        entityId: 'default',
        changesAfter: result,
      },
    });
    return result;
  });
}

export const gamificationService = {
  me,
  leaderboard,
  publicInstructorTier,
  redeem,
  cancelReward,
  adminSettings,
  adminUpdateSettings,
  adminOverview,
  adminAdjustPoints,
  adminTiers,
  adminSetTier,
  adminRecompute,
};
