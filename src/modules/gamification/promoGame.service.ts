/* eslint-disable require-await */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * Homepage "Play & win": a short quiz that gives a first-time visitor a
 * personal discount coupon. A lead-generation funnel, so:
 *
 * - Anyone can read the questions; claiming a prize needs a signed-in,
 *   email-verified account (sign-in already requires a verified email, and we
 *   check again here).
 * - One play per account per round. Grading and the prize draw happen here,
 *   never in the browser, and a per-user advisory lock stops double claims.
 * - The prize is a normal reward coupon (coupons.ownerUserId): only the winner
 *   can use it, once, until it expires (validHours, for urgency). With
 *   firstPurchaseOnly it also works only on a first purchase, and buyers who
 *   already bought are told the game is for new customers.
 */
import { randomBytes, randomInt } from 'node:crypto';
import { type Request } from 'express';
import { executeDbOperation } from '../../config/database.js';
import { type Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import { hasEarlierPurchase } from '../coupon/coupon.service.js';
import { currentUser } from '../learning/learning.access.js';
import { rewardCode } from './gamification.logic.js';
import {
  checkPrizeSetup,
  DEFAULT_PRIZES,
  DEFAULT_QUESTIONS,
  describePrize,
  drawPrize,
  grade,
  type PromoPrize,
  type PromoQuestion,
  PromoRuleError,
  prizeOdds,
  publicQuestions,
} from './promoGame.logic.js';
import { PlaySchema, PromoPrizeSchema, PromoQuestionSchema, UpdatePromoGameSchema } from './promoGame.validation.js';

type Db = Prisma.TransactionClient;
type Actor = { user?: { id?: string; email?: string } };

const COUNTED = { notIn: ['FAILED', 'CANCELLED'] } as Prisma.EnumOrderStatusFilter;

async function readGame(db: Db) {
  return db.promoGame.upsert({
    where: { id: 'default' },
    create: {
      id: 'default',
      questions: DEFAULT_QUESTIONS as unknown as Prisma.InputJsonValue,
      prizes: DEFAULT_PRIZES as unknown as Prisma.InputJsonValue,
    },
    update: {},
  });
}

/** Stored JSON is re-validated on read, so a bad row can never reach players. */
const parseContent = (row: { questions: Prisma.JsonValue; prizes: Prisma.JsonValue }) => {
  const questions = PromoQuestionSchema.array().safeParse(row.questions);
  const prizes = PromoPrizeSchema.array().safeParse(row.prizes);
  return {
    questions: (questions.success ? questions.data : []) as PromoQuestion[],
    prizes: (prizes.success ? prizes.data : []) as PromoPrize[],
  };
};

const prizeView = (p: PromoPrize) => ({ id: p.id, label: p.label, description: describePrize(p), minCorrect: p.minCorrect });

const asAppError = (error: unknown): never => {
  if (error instanceof PromoRuleError) {throw new AppError(error.message, error.statusCode);}
  throw error;
};

/** Public: what the homepage needs to show the game. No answers, no odds weights. */
async function publicGame() {
  return executeDbOperation(async prisma => {
    const game = await readGame(prisma);
    const { questions, prizes } = parseContent(game);
    const live = game.isEnabled && questions.length > 0 && checkPrizeSetup(prizes, questions.length) === null;
    if (!live) {return { enabled: false as const };}
    return {
      enabled: true as const,
      round: game.round,
      title: game.title,
      subtitle: game.subtitle,
      validHours: game.validHours,
      firstPurchaseOnly: game.firstPurchaseOnly,
      questions: publicQuestions(questions),
      prizes: prizes.filter(p => p.weight > 0).map(prizeView),
    };
  });
}

const playView = (
  row: {
    correct: number;
    total: number;
    prizeLabel: string;
    createdAt: Date;
    coupon: {
      code: string;
      discountType: 'PERCENT' | 'FIXED';
      discountValue: Prisma.Decimal;
      maxDiscount: Prisma.Decimal | null;
      minOrderAmount: Prisma.Decimal | null;
      scope: 'ALL' | 'COURSES' | 'BOOKS' | 'PRODUCTS';
      endsAt: Date | null;
      deletedAt: Date | null;
      firstPurchaseOnly: boolean;
      redemptions: { orderId: string }[];
    } | null;
  },
  now = new Date()
) => {
  const c = row.coupon;
  return {
    correct: row.correct,
    total: row.total,
    prize: row.prizeLabel,
    playedAt: row.createdAt,
    coupon: c && {
      code: c.code,
      description: describePrize({
        discountType: c.discountType,
        discountValue: Number(c.discountValue),
        maxDiscount: c.maxDiscount === null ? null : Number(c.maxDiscount),
        minOrderAmount: c.minOrderAmount === null ? null : Number(c.minOrderAmount),
        scope: c.scope,
      }),
      scope: c.scope,
      endsAt: c.endsAt,
      firstPurchaseOnly: c.firstPurchaseOnly,
      status: c.deletedAt
        ? ('cancelled' as const)
        : c.redemptions.length
          ? ('used' as const)
          : c.endsAt && c.endsAt <= now
            ? ('expired' as const)
            : ('active' as const),
    },
  };
};

const playSelect = {
  correct: true,
  total: true,
  prizeLabel: true,
  createdAt: true,
  coupon: {
    select: {
      code: true,
      discountType: true,
      discountValue: true,
      maxDiscount: true,
      minOrderAmount: true,
      scope: true,
      endsAt: true,
      deletedAt: true,
      firstPurchaseOnly: true,
      redemptions: { where: { order: { status: COUNTED } }, select: { orderId: true } },
    },
  },
} satisfies Prisma.PromoGamePlaySelect;

/** Can this account play, and what did it win this round? */
async function myPlay(req: Request) {
  return executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req as Actor);
    const game = await readGame(prisma);
    const done = await prisma.promoGamePlay.findUnique({
      where: { userId_round: { userId: user.id, round: game.round } },
      select: playSelect,
    });
    if (done) {return { canPlay: false, reason: 'played' as const, result: playView(done) };}
    if (game.firstPurchaseOnly && (await hasEarlierPurchase(prisma, user.id))) {
      return { canPlay: false, reason: 'not_first_purchase' as const, result: null };
    }
    return { canPlay: true, reason: null, result: null };
  });
}

/** One student's plays run one at a time, so a prize can't be claimed twice. */
const lockUser = (tx: Db, userId: string) =>
  tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`promo-game:${userId}`}, 0))::text`;

async function play(req: Request) {
  const { answers } = PlaySchema.parse(req.body ?? {});
  return executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      const actor = await currentUser(tx, req as Actor);
      await lockUser(tx, actor.id);
      const user = await tx.user.findUnique({ where: { id: actor.id }, select: { isEmailVerified: true } });
      if (!user?.isEmailVerified) {throw new AppError('Please verify your email to claim your prize.', 403);}

      const game = await readGame(tx);
      const { questions, prizes } = parseContent(game);
      if (!game.isEnabled || questions.length === 0 || checkPrizeSetup(prizes, questions.length) !== null) {
        throw new AppError('The game is not running right now.', 409);
      }

      // A second submit (double click, retry after a timeout) returns the first result.
      const existing = await tx.promoGamePlay.findUnique({
        where: { userId_round: { userId: actor.id, round: game.round } },
        select: playSelect,
      });
      if (existing) {return { alreadyPlayed: true, ...playView(existing) };}

      if (game.firstPurchaseOnly && (await hasEarlierPurchase(tx, actor.id))) {
        throw new AppError('This game is for first-time buyers. Thanks for already learning with Aloskill!', 403);
      }

      let score: { correct: number; total: number };
      let prize: PromoPrize;
      try {
        score = grade(questions, answers);
        prize = drawPrize(prizes, score.correct, max => randomInt(max));
      } catch (error) {
        return asAppError(error);
      }

      let code = rewardCode(randomBytes(8), 'WIN');
      for (let i = 0; i < 5 && (await tx.coupon.findUnique({ where: { code }, select: { id: true } })); i++) {
        code = rewardCode(randomBytes(8), 'WIN');
      }
      const coupon = await tx.coupon.create({
        data: {
          code,
          description: `Play & win prize: ${prize.label}`,
          discountType: prize.discountType,
          discountValue: prize.discountValue,
          maxDiscount: prize.discountType === 'PERCENT' ? prize.maxDiscount : null,
          minOrderAmount: prize.minOrderAmount,
          scope: prize.scope,
          endsAt: new Date(Date.now() + game.validHours * 3_600_000),
          usageLimit: 1,
          perUserLimit: 1,
          firstPurchaseOnly: game.firstPurchaseOnly,
          ownerUserId: actor.id,
          createdById: actor.id,
        },
      });
      const created = await tx.promoGamePlay.create({
        data: {
          userId: actor.id,
          round: game.round,
          correct: score.correct,
          total: score.total,
          prizeId: prize.id,
          prizeLabel: prize.label,
          couponId: coupon.id,
        },
        select: playSelect,
      });
      return { alreadyPlayed: false, ...playView(created) };
    })
  );
}

// ── Admin ────────────────────────────────────────────────────────────────

async function adminActor(db: Db, req: Request) {
  const user = await currentUser(db, req as Actor);
  if (!user.assignedRole.some(r => r.role === 'ADMIN')) {throw new AppError('Admin access required.', 403);}
  return user;
}

const adminView = (game: Awaited<ReturnType<typeof readGame>>) => {
  const { questions, prizes } = parseContent(game);
  return {
    isEnabled: game.isEnabled,
    title: game.title,
    subtitle: game.subtitle,
    round: game.round,
    validHours: game.validHours,
    firstPurchaseOnly: game.firstPurchaseOnly,
    questions,
    prizes,
    /** Chance of each prize for a player with no correct answers and with all correct. */
    odds: { lowest: prizeOdds(prizes, 0), highest: prizeOdds(prizes, questions.length) },
    setupProblem: checkPrizeSetup(prizes, questions.length),
    updatedAt: game.updatedAt,
  };
};

/** Settings plus funnel numbers: plays, coupons used, discount given, per prize. */
async function adminGame() {
  return executeDbOperation(async prisma => {
    const game = await readGame(prisma);
    const [plays, playsThisRound, byPrize, used] = await Promise.all([
      prisma.promoGamePlay.count(),
      prisma.promoGamePlay.count({ where: { round: game.round } }),
      prisma.promoGamePlay.groupBy({ by: ['prizeId', 'prizeLabel'], where: { round: game.round }, _count: { _all: true } }),
      prisma.couponRedemption.findMany({
        where: { coupon: { promoPlay: { isNot: null } }, order: { status: COUNTED } },
        select: { discountAmount: true, coupon: { select: { promoPlay: { select: { round: true, prizeId: true } } } } },
      }),
    ]);
    const usedThisRound = used.filter(u => u.coupon.promoPlay?.round === game.round);
    return {
      ...adminView(game),
      stats: {
        plays,
        playsThisRound,
        couponsUsed: used.length,
        couponsUsedThisRound: usedThisRound.length,
        discountGiven: used.reduce((sum, u) => sum + Number(u.discountAmount), 0),
        byPrize: byPrize.map(p => ({
          prizeId: p.prizeId,
          label: p.prizeLabel,
          won: p._count._all,
          used: usedThisRound.filter(u => u.coupon.promoPlay?.prizeId === p.prizeId).length,
        })),
      },
    };
  });
}

async function adminUpdateGame(req: Request) {
  const body = UpdatePromoGameSchema.parse(req.body ?? {});
  return executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      const admin = await adminActor(tx, req);
      const current = await readGame(tx);
      const content = parseContent(current);
      const questions = body.questions ?? content.questions;
      const prizes: PromoPrize[] = body.prizes ?? content.prizes;
      const isEnabled = body.isEnabled ?? current.isEnabled;
      const problem = checkPrizeSetup(prizes, questions.length);
      if (problem && isEnabled) {throw new AppError(problem, 400);}

      const row = await tx.promoGame.update({
        where: { id: 'default' },
        data: {
          isEnabled,
          title: body.title,
          subtitle: body.subtitle,
          validHours: body.validHours,
          firstPurchaseOnly: body.firstPurchaseOnly,
          questions: body.questions as unknown as Prisma.InputJsonValue | undefined,
          prizes: body.prizes as unknown as Prisma.InputJsonValue | undefined,
          updatedById: admin.id,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: admin.id,
          action: 'PROMO_GAME_UPDATED',
          entityType: 'PROMO_GAME',
          entityId: 'default',
          changesBefore: adminView(current) as unknown as Prisma.InputJsonValue,
          changesAfter: adminView(row) as unknown as Prisma.InputJsonValue,
        },
      });
      return adminView(row);
    })
  );
}

/** Lets everyone play again. Coupons already won stay valid until they expire. */
async function adminNewRound(req: Request) {
  return executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      const admin = await adminActor(tx, req);
      const current = await readGame(tx);
      const row = await tx.promoGame.update({
        where: { id: 'default' },
        data: { round: { increment: 1 }, updatedById: admin.id },
      });
      await tx.auditLog.create({
        data: {
          userId: admin.id,
          action: 'PROMO_GAME_NEW_ROUND',
          entityType: 'PROMO_GAME',
          entityId: 'default',
          changesBefore: { round: current.round },
          changesAfter: { round: row.round },
        },
      });
      return adminView(row);
    })
  );
}

export const promoGameService = { publicGame, myPlay, play, adminGame, adminUpdateGame, adminNewRound };
